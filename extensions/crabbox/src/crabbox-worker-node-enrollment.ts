import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { WorkerProvider } from "openclaw/plugin-sdk/plugin-entry";
import { shellEscape } from "openclaw/plugin-sdk/string-normalization-runtime";
import { createCrabboxXfceSessionEnvironment } from "./crabbox-worker-desktop-setup.js";
import { createCrabboxNodeProcessRuntime } from "./crabbox-worker-node-process.js";
import {
  CRABBOX_LOCAL_RUNTIME_ARCHIVE_SOURCE,
  validateCrabboxOfflineRuntimeArchives,
  type CrabboxOfflineRuntimeSetupOptions,
} from "./crabbox-worker-offline-archives.js";
import type { CrabboxOperatingSystem } from "./crabbox-worker-profile.js";
import { CRABBOX_RUNTIME_DELTA_SOURCE } from "./crabbox-worker-runtime-delta.js";
import { createCrabboxRuntimePruningSource } from "./crabbox-worker-runtime-pruning.js";
import {
  createCrabboxRuntimeVerificationSource,
  type CrabboxRuntimeInstallationIdentity,
} from "./crabbox-worker-runtime-verification.js";
import {
  CRABBOX_RUNTIME_NODE_PATH,
  createCrabboxWorkerStateDirScript,
  wrapCrabboxNodeScript,
} from "./crabbox-worker-script.js";
import { resolveCrabboxSetupTimeoutMs } from "./crabbox-worker-timeouts.js";

const CLOUD_SETUP_CODE_ENV = "CRABBOX_WORKER_SETUP_CODE";
const CLOUD_BOOTSTRAP_TOKEN_ENV = "CRABBOX_WORKER_BOOTSTRAP_TOKEN";
const CLOUD_WORKER_CODEX_ENV = "CRABBOX_WORKER_CODEX_CONFIG";

const LINUX_PLATFORM_TRUST_SETUP = `set -eu
if [ -x /usr/sbin/update-ca-certificates ]; then
  (
    unset ${CLOUD_SETUP_CODE_ENV} ${CLOUD_BOOTSTRAP_TOKEN_ENV} ${CLOUD_WORKER_CODEX_ENV}
    if [ "$(id -u)" = 0 ]; then
      /usr/sbin/update-ca-certificates
    else
      sudo -n -- /usr/sbin/update-ca-certificates
    fi
  ) || {
    echo 'Cloud worker platform trust registration failed; repair system certificate setup before enrollment' >&2
    exit 1
  }
fi
`;

export type CrabboxWorkerNodeEnrollment = Awaited<
  ReturnType<
    NonNullable<NonNullable<Parameters<WorkerProvider["provision"]>[2]>["beginNodeEnrollment"]>
  >
>;

export function createCrabboxNodeEnrollmentSetup(params: {
  enrollment: CrabboxWorkerNodeEnrollment;
  desktop?: boolean;
  desktopSetup?: string;
  leaseId: string;
  target?: CrabboxOperatingSystem;
}): { command: string; forwardedEnv: Record<string, string> } {
  return createCrabboxNodeSetup({ ...params, nodeBootstrap: params.enrollment.nodeBootstrap });
}

export function createCrabboxInspectedEnrollmentSetup(params: {
  inspection: string;
  baseCommit: string;
  enrollment: { command: string; forwardedEnv: Record<string, string> };
}): string {
  const verdict = `const value = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(value?.baseCommit === ${JSON.stringify(params.baseCommit)} ? value : null));`;
  return `set -eu
${CRABBOX_RUNTIME_NODE_PATH}
openclaw_completion=$(
  unset ${Object.keys(params.enrollment.forwardedEnv).join(" ")}
  ${params.inspection}
)
openclaw_completion=$(printf '%s' "$openclaw_completion" | node -e ${shellEscape(verdict)})
printf '%s' "$openclaw_completion"
if [ "$openclaw_completion" != null ]; then
  (
${params.enrollment.command}
  ) >&2
fi`;
}

export type CrabboxWorkerNodeRuntimePreparation = Awaited<
  ReturnType<
    NonNullable<NonNullable<Parameters<WorkerProvider["provision"]>[2]>["prepareNodeRuntime"]>
  >
>;

export function createCrabboxNodeRuntimeSetup(params: {
  nodeBootstrap: CrabboxWorkerNodeEnrollment["nodeBootstrap"];
  workerBundle: CrabboxWorkerNodeRuntimePreparation["workerBundle"];
  retainedRuntimeDigests?: readonly string[];
  leaseId: string;
  target?: CrabboxOperatingSystem;
}): { command: string; forwardedEnv: Record<string, string> } {
  return createCrabboxNodeSetup(params);
}

export function createCrabboxOfflineRuntimeSetup(params: CrabboxOfflineRuntimeSetupOptions): {
  command: string;
  forwardedEnv: Record<string, string>;
} {
  validateCrabboxOfflineRuntimeArchives(params);
  return createCrabboxNodeSetup({ ...params, offline: true });
}

export function createCrabboxRuntimeCacheVerification(
  params: CrabboxRuntimeInstallationIdentity & { target?: CrabboxOperatingSystem },
): { command: string; forwardedEnv: Record<string, string> } {
  for (const artifact of [params.nodeBootstrap, params.workerBundle]) {
    if (
      !/^[a-f0-9]{64}$/u.test(artifact.sha256) ||
      !Number.isSafeInteger(artifact.bytes) ||
      artifact.bytes <= 0
    ) {
      throw new Error("Runtime cache archive identity is invalid");
    }
  }
  return createCrabboxNodeSetup({
    offline: true,
    verifyOnly: true,
    nodeBootstrap: params.nodeBootstrap,
    workerBundle: params.workerBundle,
    target: params.target,
  });
}

function createCrabboxNodeSetup(
  params: {
    enrollment?: CrabboxWorkerNodeEnrollment;
    desktop?: boolean;
    desktopSetup?: string;
    target?: CrabboxOperatingSystem;
  } & (
    | ({ offline: true; leaseId?: never; verifyOnly?: false } & CrabboxOfflineRuntimeSetupOptions)
    | ({ offline: true; leaseId?: never; verifyOnly: true } & CrabboxRuntimeInstallationIdentity)
    | {
        offline?: false;
        verifyOnly?: false;
        nodeBootstrap: CrabboxWorkerNodeEnrollment["nodeBootstrap"];
        leaseId: string;
        workerBundle?: CrabboxWorkerNodeRuntimePreparation["workerBundle"];
        retainedRuntimeDigests?: readonly string[];
      }
  ),
): { command: string; forwardedEnv: Record<string, string> } {
  const { enrollment, leaseId } = params;
  const retainedDigests =
    !params.offline &&
    !enrollment &&
    params.nodeBootstrap.install !== "npm" &&
    (params.target ?? "linux") === "linux"
      ? params.retainedRuntimeDigests
      : undefined;
  const { token, linuxToolchainSetup, installLock } = params.offline ? {} : params.nodeBootstrap;
  const nodeBootstrap = params.offline
    ? params.nodeBootstrap
    : (({ token: _token, linuxToolchainSetup: _setup, installLock: _lock, ...artifact }) =>
        artifact)(params.nodeBootstrap);
  const lockArtifact = installLock
    ? (({ token: _token, ...artifact }) => artifact)(installLock)
    : undefined;
  const workerBundle =
    !params.offline && params.workerBundle
      ? (({ token: _token, ...artifact }) => artifact)(params.workerBundle)
      : params.workerBundle;
  const desktopTarget = params.desktop ? (params.target ?? "linux") : undefined;
  const downloadIdleMs = resolveTimeoutMs("plugin.crabbox.bootstrap-download-idle", 15_000);
  const crontabMs = resolveTimeoutMs("plugin.crabbox.prefetch-crontab", 10_000);
  const taskkillMs = resolveTimeoutMs("plugin.crabbox.windows-taskkill", 10_000);
  const desktopEnvironment =
    desktopTarget === "linux"
      ? [
          "set -eu",
          ...createCrabboxXfceSessionEnvironment(),
          `exec "$1" -e 'process.stdout.write(JSON.stringify({DISPLAY:process.env.DISPLAY,DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS,XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR}))'`,
        ].join("\n")
      : null;
  const script = `const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const bootstrap = ${JSON.stringify(nodeBootstrap)};
const workerBundle = ${JSON.stringify(workerBundle)};
const installLock = ${JSON.stringify(lockArtifact)};
const leaseId = ${JSON.stringify(leaseId)};
const displayName = ${JSON.stringify(enrollment?.displayName)};
const mode = ${JSON.stringify(enrollment?.mode)};
const desktopEnvironment = ${JSON.stringify(desktopEnvironment)};
const desktopSetup = ${JSON.stringify(params.desktopSetup)};
const credentials = ${params.offline ? "undefined" : `process.env.${CLOUD_BOOTSTRAP_TOKEN_ENV}`};
const setupCode = ${params.offline ? "undefined" : `process.env.${CLOUD_SETUP_CODE_ENV}`};
const workerCodexBase64 = ${params.offline ? "undefined" : `process.env.${CLOUD_WORKER_CODEX_ENV}`};
delete process.env.${CLOUD_BOOTSTRAP_TOKEN_ENV};
delete process.env.${CLOUD_SETUP_CODE_ENV};
delete process.env.${CLOUD_WORKER_CODEX_ENV};
if (process.platform !== "win32") process.umask(0o077);
let phase;
let phaseStarted = performance.now();
const failureMessage = (artifact, failedPhase, code, origin) => "Cloud worker " + artifact + " " + failedPhase + " failed" + (code ? " (" + code + ")" : "") + (origin ? " from " + origin : "");
const setPhase = (next) => {
  if (phase === next) return;
  const now = performance.now();
  if (phase) console.error("CRABBOX_TIMING:openclaw-bootstrap-" + phase.toLowerCase().replaceAll(" ", "-") + ":" + Math.round(now - phaseStarted));
  phaseStarted = now;
  phase = next;
  console.error("CRABBOX_PHASE:openclaw-bootstrap-" + next.toLowerCase().replaceAll(" ", "-"));
};
setPhase("preparation");
(async () => {
  let tokens;
  try { tokens = JSON.parse(credentials || "{}"); }
  catch { throw new Error("Cloud worker bootstrap credential format is invalid"); }
  const home = fs.realpathSync(os.homedir());
  const stateDir = ${leaseId === undefined ? "undefined" : createCrabboxWorkerStateDirScript(leaseId)};
  const stageWorkerCodex = () => {
    if (!workerCodexBase64) return;
    let settings;
    try { settings = JSON.parse(Buffer.from(workerCodexBase64, "base64").toString("utf8")); }
    catch { throw new Error("Cloud worker Codex settings are invalid"); }
    const { configToml, helperScript, helperPath, configVersion } = settings;
    if (![configToml, helperScript, helperPath, configVersion].every((value) => typeof value === "string" && value.length > 0) || !/^[a-f0-9]{64}$/.test(configVersion)) throw new Error("Cloud worker Codex settings are incomplete");
    if ([configToml, helperScript].some((value) => Buffer.byteLength(value, "utf8") > 16 * 1024)) throw new Error("Cloud worker Codex settings exceed their size limit");
    const helperName = path.basename(helperPath);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\\.mjs$/.test(helperName) || configToml.split(helperPath).length !== 2) throw new Error("Cloud worker Codex helper path is missing or ambiguous");
    const directory = path.join(stateDir, "codex-runtime");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) throw new Error("Cloud worker Codex settings directory is unsafe");
    if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
    const config = configToml.replace(helperPath, path.join(directory, helperName));
    const versionFile = path.join(directory, "version");
    // A replay must not change the configuration behind an already advertised command identity.
    if (fs.existsSync(versionFile) && (
      fs.readFileSync(versionFile, "utf8") !== configVersion ||
      fs.readFileSync(path.join(directory, "config.toml"), "utf8") !== config ||
      fs.readFileSync(path.join(directory, helperName), "utf8") !== helperScript
    )) throw new Error("Cloud worker Codex version changed on an existing lease; reprovision the worker");
    const writePrivate = (name, content) => {
      const destination = path.join(directory, name);
      const temporary = destination + "." + crypto.randomUUID();
      try {
        fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, destination);
      } finally { fs.rmSync(temporary, { force: true }); }
    };
    writePrivate(helperName, helperScript);
    writePrivate("config.toml", config);
    writePrivate("version", configVersion);
  };
  const runtimeRoot = path.join(home, ".openclaw-worker", "node-runtimes");
  const runtimeDir = path.join(runtimeRoot, bootstrap.sha256);
  const cli = path.join(runtimeDir, "node_modules", "openclaw", "openclaw.mjs");
  const pidFile = stateDir && path.join(stateDir, "node.pid");
  const launchFile = stateDir && path.join(stateDir, "node-launch.json");
  const setupFile = stateDir && path.join(stateDir, "setup-code");
  const runtimeLink = stateDir && path.join(stateDir, "runtime");
  const nodeEnv = { ...process.env, ...(mode ? { OPENCLAW_STATE_DIR: stateDir } : {}) };
  // Tools travel inside the verified full-node artifact and share its preparation identity.
  if (process.platform !== "win32") {
    nodeEnv.PATH = (process.platform === "linux" ? path.dirname(process.execPath) + path.delimiter : "") + path.join(runtimeDir, "node_modules", "openclaw", "dist", "worker-tools", "bin") + path.delimiter + (nodeEnv.PATH || "");
  }
  const subprocessError = (message, result) => {
    let detail = [result.error?.message, result.stderr].filter(Boolean).join("\\n");
    // Sanitize complete values before truncation can leave an unrecognizable credential fragment.
    const privateValues = [credentials, setupCode, ...Object.values(tokens), ...Object.values(nodeEnv)]
      .filter((value) => typeof value === "string" && value.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const value of privateValues) detail = detail.replaceAll(value, "[redacted]");
    detail = detail
      .replace(/\\b(?:Bearer|Basic)\\s+\\S+/gi, "[redacted]")
      .replace(/([A-Za-z_][A-Za-z0-9_]*\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s]+)/g, "$1[redacted]")
      .replace(/\\s+/g, " ").trim();
    const bytes = Buffer.from(detail);
    let start = Math.max(0, bytes.length - 512);
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    const cause = new Error("exit code " + (result.status ?? "unknown") + ", signal " + (result.signal ?? "none") + (detail ? ": " + bytes.subarray(start).toString("utf8") : ""));
    return new Error(message + ": " + cause.message, { cause });
  };
  const finishDesktopSetup = () => {
    if (!desktopSetup) return;
    setPhase("desktop setup");
    // The wallpaper can exceed the OS argument limit; stream the owned script over stdin.
    if (process.platform === "win32") {
      runWindowsDesktopPowerShell(desktopSetup);
      return;
    }
    const result = spawnSync("bash", ["-s"], { input: desktopSetup, env: nodeEnv, stdio: ["pipe", "inherit", "inherit"], timeout: ${resolveCrabboxSetupTimeoutMs()}, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Cloud worker desktop setup failed" + (result.signal ? " (" + result.signal + ")" : " with exit code " + result.status));
  };
  const directoryOptions = process.platform === "win32" ? {} : { mode: 0o700 };
  // Forks of a warm image load disk blocks lazily on first read, so a cold node start
  // spends ~30 s on serial reads. A boot-time parallel read of the current runtime
  // overlaps that with SSH readiness. Best effort: images without cron keep the cold start.
  // Only a Crabbox run on this lease edits the crontab; local executions (tests) never do.
  const installRuntimePrefetch = () => {
    if (!leaseId || process.platform !== "linux" || process.env.CRABBOX_LEASE_ID !== leaseId) return;
    try {
      const script = path.join(runtimeRoot, ".prefetch.sh");
      const nodeDir = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
      fs.writeFileSync(path.join(runtimeRoot, ".prefetch"), runtimeDir + "\\n" + nodeDir + "\\n");
      fs.writeFileSync(script, '#!/bin/sh\\ncd "$(dirname "$0")" || exit 0\\ndate +%s.%N > .prefetch.log\\nwhile IFS= read -r dir; do find "$dir" -type f -print0; done < .prefetch | xargs -0 -n 64 -P 64 cat > /dev/null 2>&1\\ndate +%s.%N >> .prefetch.log\\n', { mode: 0o700 });
      const current = spawnSync("crontab", ["-l"], { encoding: "utf8", timeout: ${crontabMs}, env: { ...process.env, LC_ALL: "C" } });
      if (current.error || current.signal) return;
      if (current.status !== 0 && !(current.status === 1 && !current.stdout && current.stderr.trim() === "no crontab for " + os.userInfo().username)) return;
      const entry = "@reboot /bin/sh " + script;
      if (current.stdout.split("\\n").includes(entry)) return;
      const separator = current.stdout && !current.stdout.endsWith("\\n") ? "\\n" : "";
      spawnSync("crontab", ["-"], { input: current.stdout + separator + entry + "\\n", timeout: ${crontabMs} });
    } catch { /* Prefetch is optional; failed setup keeps the ordinary cold-start path. */ }
  };
  const launcher = path.join(process.env.ProgramFiles || "C:\\\\Program Files", "Crabbox", "bin", "Start-CrabboxDetachedProcess.ps1");
  if (process.platform === "win32" && mode && !${JSON.stringify(desktopTarget === "windows/normal")} && !fs.existsSync(launcher)) {
    throw new Error("Cloud worker requires " + launcher + "; update the Crabbox Windows bootstrap image and reprovision the worker");
  }
  if (desktopEnvironment) {
    // Inspect XFCE only after stripping forwarded credentials from every child environment.
    const desktop = spawnSync("bash", ["-c", desktopEnvironment, "bash", process.execPath], { env: nodeEnv, encoding: "utf8", timeout: ${resolveTimeoutMs("plugin.crabbox.desktop-session-environment", 60_000)} });
    if (desktop.status !== 0) throw new Error(desktop.stderr?.trim() || "Cloud worker XFCE session is unavailable");
    delete nodeEnv.XDG_RUNTIME_DIR;
    Object.assign(nodeEnv, JSON.parse(desktop.stdout));
  }
  ${createCrabboxRuntimeVerificationSource()}
  const runTar = (args, packedArchive) => new Promise((resolve, reject) => {
    const child = spawn(process.platform === "win32" ? "tar.exe" : "tar", args, { env: nodeEnv, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const output = []; let bytes = 0; let failure;
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") {
          const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { env: nodeEnv, windowsHide: true, stdio: "ignore", timeout: ${taskkillMs} });
          if (result.error) failure ||= result.error;
        }
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if (error.code !== "ESRCH") failure ||= error; }
    };
    const stop = () => { failure ||= downloadAbort.signal.reason; kill(); };
    const cancel = () => downloadAbort.abort(new Error("Cloud worker runtime extraction cancelled"));
    const timeout = setTimeout(() => { failure = new Error("Cloud worker runtime extraction timed out"); kill(); }, ${resolveTimeoutMs("plugin.crabbox.runtime-archive-extraction", 600_000)});
    process.once("SIGTERM", cancel); process.once("SIGINT", cancel);
    downloadAbort.signal.addEventListener("abort", stop, { once: true });
    const hash = packedArchive ? crypto.createHash("sha512") : undefined;
    const compressed = packedArchive ? require("node:zlib").createGzip({ level: 1 }) : undefined;
    compressed?.on("data", (chunk) => hash.update(chunk));
    const packing = packedArchive ? require("node:stream/promises").pipeline(child.stdout, compressed, fs.createWriteStream(packedArchive, { flags: "wx", mode: 0o600 }), { signal: downloadAbort.signal }).catch((error) => { failure = error; kill(); }) : undefined;
    if (!packedArchive) child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) { failure = new Error("Cloud worker runtime archive listing exceeds its limit"); kill(); }
      else output.push(chunk);
    });
    const stderr = Buffer.alloc(8192); let captured = 0;
    child.stderr.on("data", (chunk) => { captured += chunk.copy(stderr, captured); });
    child.once("error", (error) => { failure = error; });
    child.once("close", async (status, signal) => {
      await packing;
      clearTimeout(timeout); process.removeListener("SIGTERM", cancel); process.removeListener("SIGINT", cancel);
      downloadAbort.signal.removeEventListener("abort", stop);
      if (failure) return reject(failure);
      if (status !== 0) {
        // Drop the partial line rather than send a cut credential to the redactor.
        const end = captured < stderr.length ? captured : Math.max(0, stderr.lastIndexOf("\\n"));
        return reject(subprocessError("Cloud worker runtime archive extraction failed", { status, signal, stderr: stderr.toString("utf8", 0, end) }));
      }
      resolve(packedArchive ? hash.digest("base64") : Buffer.concat(output).toString("utf8"));
    });
    if (downloadAbort.signal.aborted) stop();
  });
  const extractRuntimeArchive = async (archive, packageRoot, expected) => {
    const names = (await runTar(["-tzf", archive])).trimEnd().split("\\n");
    const seen = new Set();
    if (names.length > 250000) throw new Error("Cloud worker runtime archive exceeds its entry limit");
    for (const name of names) {
      const relative = name.endsWith("/") ? name.slice(0, -1) : name;
      if (seen.has(relative) || relative.includes("\\\\") || path.posix.normalize(relative) !== relative || (relative !== "package" && !relative.startsWith("package/")) || relative.split("/").some((part) => !part || part === ".." || part === ".") || (expected && !expected.has(relative))) throw new Error("Cloud worker runtime archive path is unsafe");
      seen.add(relative);
    }
    if (expected && seen.size !== expected.size) throw new Error("Cloud worker runtime delta is incomplete; reprovision the worker");
    const types = (await runTar(["-tvzf", archive])).trimEnd().split("\\n");
    if (types.some((entry) => !["-", "d"].includes(entry[0]))) throw new Error("Cloud worker runtime archive contains an unsafe entry type");
    await runTar(["-xzf", archive, "--strip-components=1", "--no-same-owner", "--no-same-permissions", "-C", packageRoot]);
  };
  ${CRABBOX_RUNTIME_DELTA_SOURCE}
  const downloadAttempt = async (artifact, token, archive, offset, reportPhase) => {
    reportPhase("download connection");
    // A reset after the final bytes needs verification, not an unsatisfiable range.
    if (offset >= artifact.bytes) {
      await verifyArchive(fs.createReadStream(archive), artifact);
      return;
    }
    if (!token) throw new Error("Cloud worker bootstrap download authority is unavailable");
    const url = new URL(artifact.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (artifact.tlsFingerprint && url.protocol !== "https:")) throw new Error("Cloud worker bootstrap artifact transport is invalid");
    const normalizePin = (value) => value.trim().replace(/^sha256:/i, "").replaceAll(":", "").toLowerCase();
    const pin = artifact.tlsFingerprint ? normalizePin(artifact.tlsFingerprint) : undefined;
    if (pin && !/^[a-f0-9]{64}$/.test(pin)) throw new Error("Cloud worker bootstrap TLS fingerprint is invalid");
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(url, {
      agent: false, ...(artifact.representation === "files" ? { method: "POST" } : {}), headers: { authorization: "Bearer " + token, ...(artifact.representation ? { "x-openclaw-artifact": artifact.representation } : {}), ...(artifact.selection !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(JSON.stringify(artifact.selection))) } : {}), ...(offset ? { range: "bytes=" + offset + "-" } : {}) }, signal: downloadAbort.signal,
      ...(pin ? { rejectUnauthorized: false, session: Buffer.alloc(0) } : {}),
    });
    // The response/body readers still reject; keep errors observed between their awaits.
    request.on("error", () => {});
    request.once("response", (response) => response.on("error", () => {}));
    // Observe transport progress without changing when the pinned request may send credentials.
    request.once("socket", (socket) => {
      socket.setTimeout(${downloadIdleMs}, () => request.destroy(Object.assign(new Error("Cloud worker bootstrap download stalled for ${downloadIdleMs / 1000} seconds without progress"), { code: "ETIMEDOUT" })));
      socket.once("connect", () => { reportPhase(url.protocol === "https:" ? "download TLS" : "download HTTP response"); });
      socket.once("secureConnect", () => { if (!pin) reportPhase("download HTTP response"); });
    });
    const pendingResponse = once(request, "response").then(([response]) => response);
    // Pinned private certificates authenticate the socket before any bearer bytes leave.
    void (async () => {
      if (pin) {
        const [socket] = await once(request, "socket");
        await once(socket, "secureConnect");
        if (normalizePin(socket.getPeerCertificate().fingerprint256 ?? "") !== pin) throw new Error("Cloud worker bootstrap TLS fingerprint mismatch");
        reportPhase("download HTTP response");
      }
      request.end(artifact.selection !== undefined ? JSON.stringify(artifact.selection) : undefined);
    })().catch((error) => request.destroy(error));
    const response = await pendingResponse;
    try {
      if (response.statusCode === 416 && offset) {
        fs.rmSync(archive, { force: true });
        throw Object.assign(new Error("Cloud worker bootstrap resume range was rejected"), { code: "ARTIFACT_RANGE_MISMATCH" });
      }
      if (response.statusCode !== 200 && response.statusCode !== 206) {
        const error = Object.assign(new Error("Cloud worker bootstrap download failed with HTTP " + response.statusCode), { statusCode: response.statusCode });
        if (response.statusCode === 503) {
          let body = "";
          for await (const chunk of response) {
            if (Buffer.byteLength(body) + chunk.byteLength > 1024) { body = ""; break; }
            body += chunk.toString("utf8");
          }
          try { if (JSON.parse(body)?.error === "transfer_in_progress") error.code = "TRANSFER_IN_PROGRESS"; }
          catch { /* Other proxy responses remain ordinary HTTP failures. */ }
        }
        throw error;
      }
      if (artifact.representation && artifact.bytes === undefined) {
        artifact.bytes = Number(response.headers["content-length"]);
        artifact.sha256 = response.headers["x-openclaw-content-sha256"];
        if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || artifact.bytes > 512 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error("Cloud worker runtime transfer identity is invalid; rebuild the Gateway");
      }
      if (response.statusCode === 200) {
        // An older Gateway or proxy may ignore Range; never append its full response.
        fs.rmSync(archive, { force: true });
        offset = 0;
      } else if (response.headers["content-range"] !== "bytes " + offset + "-" + (artifact.bytes - 1) + "/" + artifact.bytes) {
        fs.rmSync(archive, { force: true });
        throw Object.assign(new Error("Cloud worker bootstrap resume range does not match the Gateway"), { code: "ARTIFACT_RANGE_MISMATCH" });
      }
      if (response.headers["content-length"] !== undefined && Number(response.headers["content-length"]) !== artifact.bytes - offset) {
        fs.rmSync(archive, { force: true });
        throw Object.assign(new Error("Cloud worker bootstrap archive length does not match the Gateway"), response.statusCode === 206 ? { code: "ARTIFACT_RANGE_MISMATCH" } : {});
      }
      reportPhase("download body");
      const output = await fsp.open(archive, offset ? "a" : "wx", 0o600);
      try {
        for await (const chunk of response) {
          offset += chunk.byteLength;
          if (offset > artifact.bytes) throw new Error("Cloud worker bootstrap archive exceeds its declared size");
          await output.writeFile(chunk);
        }
      }
      finally { await output.close(); }
      await verifyArchive(fs.createReadStream(archive), artifact);
    } finally { response.destroy(); }
  };
  const downloadArchive = async (artifact, token, archive, reportPhase = setPhase, optional = false) => {
    let downloadPhase;
    let origin;
    const downloadArtifact = artifact === workerBundle ? "archive" : "node bootstrap";
    const progress = (next) => { downloadPhase = next; reportPhase(next); };
    let attempt = 1;
    let retries = 0;
    let noProgressFailures = 0;
    // A fresh no-progress streak waits about 24-40 seconds through edge reconnects.
    const maxNoProgressFailures = 9;
    let offset = 0;
    let retainedAnyBytes = false;
    const partial = archive + ".partial";
    try {
      ${CRABBOX_LOCAL_RUNTIME_ARCHIVE_SOURCE}
      origin = new URL(artifact.url).origin;
      for (;;) {
        try {
          if (retries > 0) await delay(Math.round(250 * 2 ** Math.min(retries - 1, 5) * (0.75 + Math.random() * 0.5)), undefined, { signal: downloadAbort.signal });
          downloadAbort.signal.throwIfAborted();
          await downloadAttempt(artifact, token, partial, offset, progress);
          fs.renameSync(partial, archive);
          return;
        } catch (error) {
          if (downloadAbort.signal.aborted) throw downloadAbort.signal.reason;
          const busy = error.code === "TRANSFER_IN_PROGRESS";
          const transient = busy || ["ARTIFACT_RANGE_MISMATCH", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "ABORT_ERR", "ETIMEDOUT", "ESOCKETTIMEDOUT", "EAI_AGAIN"].includes(error.code) || [502, 503, 504, 520, 521, 522, 523, 524, 530].includes(error.statusCode);
          if (transient && !busy) {
            let retainedBytes = 0;
            try { retainedBytes = (await fsp.stat(partial)).size; }
            catch (statError) { if (statError.code !== "ENOENT") throw statError; }
            // Count retained progress, not bytes replayed by a proxy that ignores Range.
            noProgressFailures = retainedBytes > offset ? 0 : noProgressFailures + 1;
            offset = retainedBytes;
            retainedAnyBytes ||= retainedBytes > 0;
          }
          if (!transient || noProgressFailures === maxNoProgressFailures) {
            const hint = !retainedAnyBytes && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"].includes(error.code)
              ? " The worker could not reach the Gateway public origin <" + origin + ">; verify the provider's network can reach it (for example with curl from a sandbox) or configure gateway.publicOrigin on a reachable hostname."
              : "";
            throw Object.assign(new Error(error.message + " (download attempt " + attempt + (noProgressFailures === maxNoProgressFailures ? "; " + maxNoProgressFailures + " consecutive no-progress failures" : "") + ")" + hint, { cause: error }), { code: error.code });
          }
          if (!busy) attempt++;
          retries++;
          console.error(failureMessage("bootstrap", downloadPhase, error.code || "HTTP_" + error.statusCode, origin) + "; retrying download attempt " + attempt + " (" + noProgressFailures + "/" + maxNoProgressFailures + " consecutive no-progress failures)");
        }
      }
    } catch (error) {
      if (optional) throw error;
      if (!downloadAbort.signal.aborted) {
        downloadAbort.abort(Object.assign(new Error(failureMessage(downloadArtifact, downloadPhase || phase, error.code, origin) + ": " + error.message, { cause: error }), { code: error.code, downloadPhase, downloadArtifact }));
      }
      throw downloadAbort.signal.reason;
    } finally { fs.rmSync(partial, { force: true }); }
  };
  const publishWorkerArchive = (root, downloaded) => {
    if (!workerBundle) return;
    setPhase("worker archive publication");
    const archive = workerArchivePath(root);
    const directory = path.dirname(archive);
    fs.mkdirSync(directory, { recursive: true, ...directoryOptions });
    if (fs.realpathSync(directory) !== directory || !fs.lstatSync(directory).isDirectory()) throw new Error("Cloud worker prepared archive directory is unsafe");
    if (downloaded) fs.renameSync(downloaded, archive);
    // This package owns one immutable source archive; ordinary node installs never write here.
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name !== path.basename(archive) && /^[a-f0-9]{64}\\.tgz$/.test(entry.name)) {
        if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Cloud worker prepared archive directory contains an unsafe artifact");
        fs.unlinkSync(path.join(directory, entry.name));
      }
    }
  };
  // Cooperating installers and read-only verifiers pin this directory, not a persistent lock file.
  let pruneLocked = false;
  let lockRuntime;
  if (process.platform === "linux" && fs.existsSync("/usr/bin/flock") && fs.existsSync(runtimeRoot) && fs.realpathSync(runtimeRoot) === runtimeRoot) {
    const fd = fs.openSync(runtimeRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    lockRuntime = (args) => spawnSync("/usr/bin/flock", [...args, "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status === 0;
    pruneLocked = ${Boolean(retainedDigests?.length)} && !fs.existsSync(runtimeDir) && lockRuntime(["-xn"]);
    if (!pruneLocked && !lockRuntime(["-s"])) throw new Error("Cloud worker runtime directory could not be locked");
  }
  // Verify before state creation, archive pruning/publication or runtime binding.
  if (${Boolean(params.verifyOnly)}) {
    await verifyRuntime(runtimeDir);
    if (!await verifyWorkerArchive(runtimeDir)) throw new Error("Cloud worker prepared archive is missing");
    reportRuntimeInstallation("existing-verified");
    setPhase("complete");
    return;
  }
  if (mode) {
    fs.mkdirSync(stateDir, { recursive: true, ...directoryOptions });
    if (process.platform !== "win32") fs.chmodSync(stateDir, 0o700);
    else if (path.dirname(stateDir) === path.join(path.parse(home).root, "ocw")) {
      // The drive root does not inherit the worker profile's private permissions.
      const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
      const secureState = "$ErrorActionPreference = 'Stop'; $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; icacls.exe " + quote(stateDir) + " /inheritance:r /grant:r ('*' + $sid + ':(OI)(CI)F') /grant:r '*S-1-5-18:(OI)(CI)F' /grant:r '*S-1-5-32-544:(OI)(CI)F' | Out-Null; exit $LASTEXITCODE";
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", secureState], { env: nodeEnv, encoding: "utf8", windowsHide: true, timeout: ${resolveTimeoutMs("plugin.crabbox.windows-secure-state", 10_000)} });
      if (result.error || result.status !== 0) throw subprocessError("Cloud worker state directory permissions could not be secured", result);
    }
  }
  ${leaseId === undefined ? "const desktopTarget = undefined;" : createCrabboxNodeProcessRuntime(desktopTarget, leaseId)}
  // Lease-private settings are never part of runtime-only preparation or its captured image.
  if (mode) stageWorkerCodex();
  if (desktopTarget === "macos") finishDesktopSetup();
  if (mode && reuseNodeProcess()) {
    if (desktopTarget !== "macos") finishDesktopSetup();
    setPhase("complete");
    return;
  }
  const downloadAbort = new AbortController();
  fs.mkdirSync(runtimeRoot, { recursive: true, ...directoryOptions });
  const existingRuntime = fs.existsSync(runtimeDir);
  if (existingRuntime) await verifyRuntime(runtimeDir);
  const reusedRuntime = existingRuntime && (!workerBundle || await verifyWorkerArchive(runtimeDir));
  if (reusedRuntime) {
    publishWorkerArchive(runtimeDir);
  } else {
  ${
    retainedDigests?.length
      ? `if (!existingRuntime && pruneLocked) {
    const retained = new Set(${JSON.stringify(retainedDigests)});
    ${createCrabboxRuntimePruningSource()}
    lockRuntime(["-s"]);
  }`
      : ""
  }
  const stage = fs.mkdtempSync(path.join(runtimeRoot, "node-bootstrap-"));
  try {
    const archive = path.join(stage, "node-runtime.tgz");
    const downloadedWorker = workerBundle ? path.join(stage, "worker.tgz") : undefined;
    const installDir = existingRuntime ? runtimeDir : path.join(stage, "runtime");
    const overlap = downloadedWorker && !existingRuntime;
    if (!existingRuntime) fs.mkdirSync(installDir, directoryOptions);
    // Download only: npm and its scripts still wait for the verified runtime payload.
    const lockDownload = !existingRuntime && bootstrap.install === "npm" && installLock
      ? downloadArchive(installLock, tokens.installLock, path.join(installDir, "package-lock.json"), () => {}, true).then(() => undefined, (error) => error)
      : undefined;
    // Both capabilities expire from issuance; installation must not wait for the worker archive.
    await Promise.allSettled([
      (async () => {
        if (existingRuntime) return;
        const assembledRuntime = await acquireRuntime(archive, stage);
        downloadAbort.signal.throwIfAborted();
        if (bootstrap.install === "npm") {
        let locked = false;
        const warnUnlocked = (reason) => console.error("CRABBOX_WARNING:openclaw-bootstrap-unlocked-install:" + reason);
        if (installLock) {
          try {
            setPhase("lock download");
            const lockError = await lockDownload;
            if (lockError) throw lockError;
            if (assembledRuntime) {
              const lockPath = path.join(installDir, "package-lock.json");
              const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
              lock.packages["node_modules/openclaw"].integrity = "sha512-" + assembledRuntime.integrity;
              fs.writeFileSync(lockPath, JSON.stringify(lock));
            }
            locked = true;
          } catch (error) {
            downloadAbort.signal.throwIfAborted();
            warnUnlocked("lock download failed " + (error.code || error.statusCode || "integrity or transport error"));
          }
        } else warnUnlocked("lock unavailable from Gateway");
        const writeProject = () => fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({
          private: true,
          // npm 12 trusts only this verified package; dependency script policy stays unchanged.
          allowScripts: { ["file:" + archive]: true },
          ...(locked ? { dependencies: { openclaw: "file:../node-runtime.tgz" } } : {}),
        }), { mode: 0o600 });
        writeProject();
        setPhase(overlap ? "installation and worker download" : "installation");
        const logPath = path.join(stage, "install.log");
        const runInstall = async () => {
          const log = fs.openSync(logPath, "w", 0o600);
          try {
            const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
            if (process.platform === "win32" && !fs.existsSync(npmCli)) throw new Error("Cloud worker requires npm beside node.exe; update the Crabbox Windows bootstrap image and reprovision the worker");
            return await new Promise((resolve) => {
              const child = spawn(process.platform === "win32" ? process.execPath : "npm", [...(process.platform === "win32" ? [npmCli] : []), ...(locked ? ["ci"] : ["install", "--no-save", "--package-lock=false"]), "--prefix", installDir, "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts=false", ...(locked ? [] : [archive])], { cwd: stage, env: nodeEnv, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", log, log] });
              let error;
              const stopInstall = () => {
                if (!child.pid) return;
                // Kill the owned npm group, including lifecycle scripts, then join close below.
                try {
                  if (process.platform === "win32") {
                    const stopped = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { env: nodeEnv, windowsHide: true, stdio: "ignore", timeout: ${taskkillMs} });
                    if (stopped.error) error = stopped.error;
                  } else process.kill(-child.pid, "SIGKILL");
                } catch (cause) { if (cause.code !== "ESRCH") error = cause; }
              };
              const timeout = setTimeout(() => {
                error = new Error("Cloud worker bootstrap package installation timed out");
                stopInstall();
              }, ${resolveTimeoutMs("plugin.crabbox.bootstrap-package-install", 600_000)});
              const cancelInstall = () => downloadAbort.abort(new Error("Cloud worker bootstrap installation cancelled"));
              process.once("SIGTERM", cancelInstall);
              process.once("SIGINT", cancelInstall);
              child.once("error", (cause) => { error = cause; });
              child.once("close", (status, signal) => {
                clearTimeout(timeout);
                process.removeListener("SIGTERM", cancelInstall);
                process.removeListener("SIGINT", cancelInstall);
                downloadAbort.signal.removeEventListener("abort", stopInstall);
                resolve({ status, signal, error });
              });
              downloadAbort.signal.addEventListener("abort", stopInstall, { once: true });
              if (downloadAbort.signal.aborted) stopInstall();
            });
          } finally { fs.closeSync(log); }
        };
        let installed = await runInstall();
        downloadAbort.signal.throwIfAborted();
        if (locked && (installed.status !== 0 || installed.error)) {
          const code = /npm (?:error|ERR!) code ([A-Z0-9_]+)/.exec(fs.readFileSync(logPath, "utf8"))?.[1];
          warnUnlocked("npm ci rejected lock " + (code || installed.signal || "exit " + installed.status));
          locked = false;
          fs.rmSync(path.join(installDir, "package-lock.json"), { force: true });
          fs.rmSync(path.join(installDir, "node_modules"), { recursive: true, force: true });
          writeProject();
          installed = await runInstall();
          downloadAbort.signal.throwIfAborted();
        }
        if (installed.status !== 0 || installed.error) {
          const tail = fs.readFileSync(logPath, "utf8").slice(-2048);
          throw new Error("Cloud worker bootstrap package installation failed (" + (installed.error?.message || installed.signal || "exit code " + installed.status) + "): " + tail);
        }
        } else {
        const packageRoot = path.join(installDir, "node_modules", "openclaw");
        fs.mkdirSync(path.dirname(packageRoot), { recursive: true, ...directoryOptions });
        if (assembledRuntime) fs.renameSync(assembledRuntime.root, packageRoot);
        else {
          fs.mkdirSync(packageRoot, directoryOptions);
          setPhase("extraction");
          await extractRuntimeArchive(archive, packageRoot);
        }
        }
        await verifyRuntime(installDir, true);
      })().catch((error) => {
        if (!downloadAbort.signal.aborted) downloadAbort.abort(Object.assign(error, { downloadPhase: phase }));
        throw downloadAbort.signal.reason;
      }),
      // The runtime branch owns the overlap marker; downloadArchive retains the worker's error phase.
      downloadedWorker ? acquireWorkerArchive(downloadedWorker, overlap ? () => {} : setPhase) : undefined,
      lockDownload,
    ]);
    // A started npm child must close before either branch can release its staging files.
    if (downloadAbort.signal.aborted) throw downloadAbort.signal.reason;
    publishWorkerArchive(installDir, downloadedWorker);
    // Archive publication completes before a fresh runtime becomes reusable or capture can begin.
    if (!existingRuntime) fs.renameSync(installDir, runtimeDir);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }
  installRuntimePrefetch();
  // A project snapshot contains only verified runtime bytes, never enrollment state.
  if (!mode) {
    // npm installations do not carry the manifest/build identity this receipt certifies.
    if (workerBundle && bootstrap.install !== "npm") reportRuntimeInstallation(reusedRuntime ? "existing-verified" : "installed");
    setPhase("complete");
    return;
  }
  setPhase("activation");
  try {
    if (!fs.lstatSync(runtimeLink).isSymbolicLink()) throw new Error("Cloud worker runtime pointer is occupied");
    fs.unlinkSync(runtimeLink);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  setPhase("plugin activation");
  const pluginIds = [...new Set([...bootstrap.enabledPluginIds, ...${JSON.stringify(params.desktop ? ["cua-computer"] : [])}])];
  if (pluginIds.length > 0) {
    // One CLI process retains the combined per-plugin time and output allowances.
    const enabled = spawnSync(process.execPath, [cli, "plugins", "enable", ...pluginIds], { env: nodeEnv, encoding: "utf8", timeout: Math.min(2 ** 31 - 1, ${resolveTimeoutMs("plugin.crabbox.enable-worker-plugin", 60_000)} * pluginIds.length), maxBuffer: 1024 * 1024 * pluginIds.length });
    if (enabled.status !== 0) throw subprocessError("Cloud worker bootstrap could not enable plugins " + pluginIds.join(", "), enabled);
  }
  // Publishing this pointer earlier makes fresh state look like a legacy installation.
  fs.symlinkSync(runtimeDir, runtimeLink, process.platform === "win32" ? "junction" : "dir");
  if (mode === "connect") {
    if (!setupCode) throw new Error("Cloud worker enrollment credential is unavailable");
    fs.writeFileSync(setupFile, setupCode + "\\n", { mode: 0o600 });
  }
  await launchNodeProcess();
  if (desktopTarget !== "macos") finishDesktopSetup();
  setPhase("complete");
})().catch((error) => { console.error(error.downloadArtifact ? error.message : failureMessage("node bootstrap", error.downloadPhase || phase, error.code) + ": " + error.message); process.exitCode = 1; });
`;
  return {
    command:
      ((params.target ?? "linux") === "linux"
        ? (enrollment ? LINUX_PLATFORM_TRUST_SETUP : "") + (linuxToolchainSetup ?? "")
        : "") +
      wrapCrabboxNodeScript(
        script.trimEnd(),
        params.target,
        "CRABBOX_NODE_ENROLLMENT_SCRIPT",
        params.verifyOnly ? "runtime" : "bootstrap",
      ),
    forwardedEnv: params.offline
      ? {}
      : {
          ...(enrollment?.workerCodex
            ? {
                [CLOUD_WORKER_CODEX_ENV]: Buffer.from(
                  JSON.stringify(enrollment.workerCodex),
                ).toString("base64"),
              }
            : {}),
          [CLOUD_BOOTSTRAP_TOKEN_ENV]: JSON.stringify({
            nodeBootstrap: token,
            workerBundle: params.workerBundle?.token,
            installLock: installLock?.token,
          }),
          ...(enrollment?.mode === "connect"
            ? { [CLOUD_SETUP_CODE_ENV]: enrollment.setupCode }
            : {}),
        },
  };
}
