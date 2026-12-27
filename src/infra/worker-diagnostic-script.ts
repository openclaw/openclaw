import fs from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, type WorkerOptions } from "node:worker_threads";
import {
  createRuntimeProcessEntrypoints,
  pluginRuntimeProcessManifest,
  runtimeProcessSealedManifest,
} from "./runtime-process-manifest.js";

export const MAX_DIAGNOSTIC_WORKER_SLOTS = 64;

const scriptBasename = (filename: string) => basename(filename).replace(/\.[cm]?[jt]s$/u, ".js");
const entries = createRuntimeProcessEntrypoints(import.meta.url);
const workerScripts = new Map<string, string>();
for (const entry of Object.values(entries)) {
  const script = scriptBasename(entry.distWorkerPath);
  workerScripts.set(script, script);
  workerScripts.set(scriptBasename(entry.sourceModulePath), script);
}
for (const entry of Object.values(pluginRuntimeProcessManifest)) {
  const script = scriptBasename(entry.distWorkerPath);
  workerScripts.set(script, script);
  workerScripts.set(scriptBasename(entry.package.distWorkerPath), script);
  workerScripts.set(scriptBasename(`${entry.sourceWorkerName}.js`), script);
}
for (const group of Object.values(runtimeProcessSealedManifest)) {
  for (const [owner, name] of group.entries) {
    const script = scriptBasename(`${name}.mjs`);
    if (!workerScripts.has(script)) {
      workerScripts.set(script, scriptBasename(entries[owner].distWorkerPath));
    }
  }
}
const workerScriptNames = new Set(workerScripts.values());
const linuxQualifiedWorkerRoles = (
  [
    [pluginRuntimeProcessManifest.logbookStore, "logbook-store"],
    [pluginRuntimeProcessManifest.teamReportsStore, "team-reports"],
    [pluginRuntimeProcessManifest.workboardSqlite, "workboard-store"],
  ] as const
).map(([entry, name]) => ({
  name,
  bundled: `/${entry.distWorkerPath}`,
  installed: `/${entry.package.name}/dist/${entry.package.distWorkerPath}`,
}));
const linuxWorkerRoleAliases = new Map([
  ["bridge", "postgres-bridge"],
  ["client-credential", "client-cred"],
  ["diagnostic-stall-observer", "stall-observer"],
  ["directory-watch-host", "dir-watch-host"],
  ["directory-watch-parent", "dir-watch-par"],
  ["discovery", "skills-discover"],
  ["gateway-state-owner-heartbeat", "gw-state-own-hb"],
  ["managed-handoff-postgres-bridge", "handoff-pg"],
  ["managed-handoff-runtime", "handoff-runtime"],
  ["node-worker-workspace-git-history.generated", "node-ws-git"],
  ["node-worker-workspace-manifest.generated", "node-ws-manif"],
  ["openclaw-agent-execution", "agent-execution"],
  ["openclaw-agent-schema-inspection", "agent-schema"],
  ["openclaw-state", "state-owner"],
  ["openclaw-state-lease-heartbeat", "state-lease-hb"],
  ["openclaw-state-ownership", "state-ownership"],
  ["openclaw-state-read", "state-read"],
  ["package-update-activation-recovery", "pkg-activation"],
  ["package-update-integrity-hasher", "pkg-integrity"],
  ["plugin-model-catalog", "model-cat-creds"],
  ["plugin-model-catalog-read", "model-cat-read"],
  ["read-only", "cron-read-only"],
  ["realtime-quicksilver-audio", "realtime-audio"],
  ["realtime-quicksilver-socket", "realtime-socket"],
  ["session-accessor.sqlite-archive", "sess-tx-archive"],
  ["session-accessor.sqlite-transcript-reports", "sess-tx-reports"],
  ["session-transcript", "sess-transcript"],
  ["session-transcript-active-facts-backfill", "sess-tx-facts"],
  ["session-transcript-projection-publication", "sess-tx-pub"],
  ["session-transcript-reconcile", "sess-tx-recon"],
  ["sqlite-readonly-location", "sqlite-ro-loc"],
  ["sqlite-readonly-native-resource", "sqlite-ro-res"],
  ["stdio", "codex-stdio"],
  ["update-candidate-state.postgres", "update-cand-pg"],
  ["worker-native-lifecycle", "native-worker"],
  ["workspace-quiescence-acquire.generated", "ws-quiesce-get"],
  ["workspace-quiescence-release.generated", "ws-quiesce-free"],
  ["workspace-quiescence-renew.generated", "ws-quiesce-keep"],
]);

export function normalizeDiagnosticWorkerScript(value: unknown): string {
  return typeof value === "string" && workerScriptNames.has(value) ? value : "other";
}

export function workerScriptName(filename: string | URL, evalSource = false): string {
  if (evalSource || (filename instanceof URL && filename.protocol !== "file:")) {
    return "other";
  }
  const pathname = filename instanceof URL ? filename.pathname : filename;
  let decoded = pathname;
  if (filename instanceof URL) {
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      // Keep the raw pathname for malformed percent-encoding.
    }
  }
  return workerScripts.get(scriptBasename(decoded)) ?? "other";
}

export function withWorkerRoleName(
  filename: string | URL,
  options?: WorkerOptions,
): WorkerOptions | undefined {
  if (process.platform !== "linux" || options?.name !== undefined) {
    return options;
  }
  const script = workerScriptName(filename, options?.eval);
  if (script === "other") {
    return options;
  }
  const path = `/${filename instanceof URL ? fileURLToPath(filename) : filename}`.replace(
    /\.[cm]?[jt]s$/u,
    ".js",
  );
  const qualified = linuxQualifiedWorkerRoles.find(
    ({ bundled, installed }) => path.endsWith(bundled) || path.endsWith(installed),
  );
  const role = script.replace(/(?:\.worker)?\.js$/u, "");
  const name =
    qualified?.name ??
    linuxWorkerRoleAliases.get(role) ??
    role.replace(/[^a-z0-9._-]/giu, "-").slice(0, 15);
  return { ...options, name };
}

export function currentWorkerDiagnosticIdentity() {
  let nativeThreadId: number | undefined;
  if (process.platform === "linux") {
    try {
      nativeThreadId = Number(basename(fs.readlinkSync("/proc/thread-self")));
    } catch {}
  }
  return {
    workerScript: isMainThread ? "main" : workerScriptName(process.argv[1] ?? ""),
    ...(nativeThreadId !== undefined && Number.isSafeInteger(nativeThreadId) && nativeThreadId > 0
      ? { nativeThreadId }
      : {}),
  };
}
