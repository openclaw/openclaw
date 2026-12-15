import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  classifyOccurrence,
  matrixCells,
  matrixJob,
  matrixPluginSource,
  readRefusalCauses,
  relayPlan,
  relayWitness,
  renderMatrixReport,
  scriptWitness,
  storedRequesterKind,
  turnOf,
  witnessScript,
} from "../../scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runProcess } from "./upgrade-survivor-shard.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32").each([true, false])(
  "uses the maintained browser-image no-build route with existing image %s",
  (existing) => {
    const root = tempDirs.make("cron-requester-image-");
    const source = readFileSync("scripts/e2e/upgrade-survivor-docker.sh", "utf8");
    const start = source.indexOf('\n  if [ "$SCENARIO" = "cron-requester-admission" ]; then\n');
    const end = source.indexOf('\n  if [ "$UPDATE_RESTART_MODE" = auto-auth ]; then\n', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const result = runProcess(
      "/bin/bash",
      [
        "-c",
        `set -eu
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"
SCENARIO=cron-requester-admission
IMAGE_NAME=fixture-base
SKIP_BUILD=1
CRON_REQUESTER_IMAGE=
docker_e2e_build_or_reuse() { printf '%s %s %s\\n' "$1" "$2" "$6" >>"$UNIT_ROOT/events"; }
docker_build_run() { echo 'unexpected direct build' >&2; return 90; }
docker_e2e_docker_cmd() {
  if [ "$3" = --format ]; then printf '%s\\n' sha256:${"a".repeat(64)}; else test "$UNIT_EXISTING" = true; fi
}
${source.slice(start, end)}
printf '%s\\n' "$CRON_REQUESTER_IMAGE" >"$UNIT_ROOT/owned"
`,
      ],
      {
        ...process.env,
        ROOT_DIR: process.cwd(),
        TMPDIR: root,
        UNIT_ROOT: root,
        UNIT_EXISTING: String(existing),
        OPENCLAW_SKIP_DOCKER_BUILD: "1",
      },
      10_000,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const events = readFileSync(path.join(root, "events"), "utf8").trim().split("\n");
    expect(events[0]).toBe("fixture-base upgrade-survivor-requester-base 1");
    expect(events[1]).toMatch(
      /^openclaw-cron-requester-browser:[a-f0-9]{64} upgrade-survivor-requester-browser 1$/,
    );
    expect(readFileSync(path.join(root, "owned"), "utf8").trim()).toBe(
      existing ? "" : events[1]!.split(" ")[0],
    );
  },
);

it.skipIf(process.platform === "win32").each([true, false])(
  "validates the selected candidate through the package owner (matching source: %s)",
  (matching) => {
    const root = tempDirs.make("cron-requester-archive-");
    const packageRoot = path.join(root, "package");
    const archive = path.join(root, "candidate.tgz");
    const commit = "a".repeat(40);
    const version = "2026.12.10";
    mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version }),
    );
    writeFileSync(path.join(packageRoot, "openclaw.mjs"), "export {};\n");
    writeFileSync(
      path.join(packageRoot, "dist/build-info.json"),
      JSON.stringify({ version, commit }),
    );
    execFileSync("tar", ["-czf", archive, "-C", root, "package"]);
    const result = runProcess(
      process.execPath,
      [
        "scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs",
        "candidate",
        packageRoot,
        archive,
      ],
      {
        ...process.env,
        OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
        OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_CONFIG_PATH: path.join(root, "state/config.json"),
        OPENCLAW_DOCKER_E2E_SELECTED_SHA: matching ? commit : "b".repeat(40),
      },
      10_000,
    );
    if (!matching) {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Candidate build commit must equal the selected source SHA");
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(readFileSync(path.join(root, "candidate-package-identity.json"), "utf8")),
    ).toMatchObject({
      sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
      version,
      buildInfo: { version, commit },
    });
  },
);

it.skipIf(process.platform === "win32").each([
  ["2026.11.5", "success", "0"],
  ["2026.12.7", "success", "0"],
  ["2026.12.8", "success", "0"],
  ["2026.11.5", "failure", "0"],
  ["2026.11.5", "success", "1"],
])(
  "enforces the published %s updater outcome %s with repair %s before requester proof",
  (baselineVersion, outcome, repair) => {
    const root = tempDirs.make("cron-requester-driver-order-");
    const events = path.join(root, "events");
    writeFileSync(events, "");
    const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
    const start = source.indexOf('\nif [ "$SCENARIO" = "cron-requester-admission" ]; then\n');
    const end = source.indexOf('\nif [ "$SCENARIO" = "cron-owner-doctor" ]; then\n', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const result = runProcess(
      "/bin/bash",
      [
        "-c",
        `set -eu
SCENARIO=cron-requester-admission
baseline_version="$UNIT_VERSION"
ARTIFACT_ROOT="$UNIT_ROOT"
BASELINE_DOCTOR_LOG="$UNIT_ROOT/doctor.log"
COMMAND_TIMEOUT=900s
CANDIDATE_SPEC="$UNIT_ROOT/candidate.tgz"
update_outcome="$UNIT_OUTCOME"
update_repair_required="$UNIT_REPAIR"
package_root() { printf '%s\\n' "$UNIT_ROOT/package"; }
node() {
  case "$2" in
    serve) printf '{}\\n' >"$UNIT_ROOT/cron-requester-service.json" ;;
    archive) printf '%s\\n' "$UNIT_ROOT/published-12.7.tgz" ;;
    *) return 1 ;;
  esac
}
phase() { printf '%s\\n' "$1" >>"$UNIT_ROOT/events"; }
openclaw_e2e_stop_process() { :; }
${source.slice(start, end)}`,
      ],
      {
        ...process.env,
        UNIT_ROOT: root,
        UNIT_VERSION: baselineVersion,
        UNIT_OUTCOME: outcome,
        UNIT_REPAIR: repair,
      },
      10_000,
    );
    const phases = readFileSync(events, "utf8").trim().split("\n");
    if (outcome !== "success" || repair !== "0") {
      expect(result.status).not.toBe(0);
      expect(phases).toContain("cron-requester-published-update");
      expect(phases).not.toContain("cron-requester-intermediate-package");
      expect(phases).not.toContain("cron-requester-candidate-update");
      return;
    }
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const ordered = [
      "cron-requester-published-package",
      "cron-requester-published-create",
      "cron-requester-baseline-stop",
      ...(baselineVersion === "2026.11.5"
        ? [
            "cron-requester-published-update",
            "cron-requester-intermediate-package",
            "cron-requester-owner-normalized",
            "cron-requester-intermediate-stop",
          ]
        : []),
      "cron-requester-candidate-package",
      "cron-requester-candidate-update",
      "cron-requester-installed-package",
      "cron-requester-candidate-start",
      "cron-requester-runtime-proof",
      "cron-requester-candidate-stop",
    ];
    expect(phases.filter((name) => ordered.includes(name))).toEqual(ordered);
    expect(phases.includes("cron-requester-published-update")).toBe(
      baselineVersion === "2026.11.5",
    );
  },
);

it.skipIf(process.platform === "win32").each([
  ["2026.11.5", true],
  ["2026.12.7", true],
  ["2026.12.8", true],
  ["2026.12.11", true],
  ["2026.12.9", false],
])("validates the audited requester worker baseline %s", (version, accepted) => {
  const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
  const start = source.indexOf("\nvalidate_worker_cell() {");
  const end = source.indexOf("\nphase storage-preflight", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const result = runProcess(
    "/bin/bash",
    [
      "-c",
      `set -eu
WORKER_CELL=1
SCENARIO=cron-requester-admission
BASELINE_RAW="openclaw@$1"
CANDIDATE_KIND=tarball
UPDATE_RESTART_MODE=manual
ROOT_MANAGED_VPS=0
LIVE_ENABLED=0
${source.slice(start, end)}
validate_worker_cell`,
      "requester-worker-baseline",
      version,
    ],
    process.env,
    10_000,
  );
  expect(result.status === 0, result.stdout + result.stderr).toBe(accepted);
});

it.skipIf(process.platform === "win32").each([
  ["2026.12.8", "Required archive SHA-256 differs"],
  ["2026.12.11", "Required archive SHA-256 differs"],
  ["2026.12.9", "Unaudited published producer"],
])("rejects unaudited requester archive bytes for %s", (version, error) => {
  const root = tempDirs.make("cron-requester-published-identity-");
  writeFileSync(path.join(root, `openclaw-${version}.tgz`), "wrong archive bytes");
  const result = runProcess(
    process.execPath,
    ["scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs", "archive", version],
    {
      ...process.env,
      OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
      OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "state/config.json"),
    },
    10_000,
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(error);
});

it.skipIf(process.platform === "win32").each([
  ["cron-requester-admission", "candidate-build", "0", true],
  ["cron-requester-admission", "wrong-build", "0", false],
  ["cron-requester-admission", "candidate-build", "51", false],
  ["base", "candidate-build", "0", true],
] as const)(
  "keeps first-hop serving verification authenticated for %s (%s/%s)",
  (scenario, buildId, authStatus, succeeds) => {
    const root = tempDirs.make("cron-requester-serving-");
    const state = path.join(root, "state");
    const version = "2026.12.6";
    const prepared = {
      runId: "serving-update",
      status: "running",
      phase: "activating",
      after: { version, buildId: "candidate-build" },
    };
    const settled = { ...prepared, phase: "finished", status: "succeeded" };
    const candidate = { version, buildId: "candidate-build" };
    const probe = {
      targets: [
        {
          url: "ws://127.0.0.1:18789",
          connect: { ok: true, rpcOk: true },
          server: { version, buildId },
        },
      ],
    };
    mkdirSync(path.join(state, "git-install/releases"), { recursive: true });
    for (const [name, value] of Object.entries({
      "update.json": prepared,
      "status.json": { lastRun: settled },
      "candidate.json": candidate,
      "probe.json": probe,
      "state/git-install/releases/.trial": {
        ...candidate,
        phase: "committed",
        runId: prepared.runId,
        outcome: { status: "succeeded" },
      },
    })) {
      writeFileSync(path.join(root, name), JSON.stringify(value));
    }
    const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
    const start = source.indexOf("\nactivate_pending_update() {");
    const end = source.indexOf("\nupdate_candidate() {", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const result = runProcess(
      "/bin/bash",
      [
        "-c",
        `set -eu
SCENARIO="$UNIT_SCENARIO"
OPENCLAW_STATE_DIR="$UNIT_ROOT/state"
ARTIFACT_ROOT="$UNIT_ROOT"
COMMAND_TIMEOUT=10
GATEWAY_AUTH_TOKEN_REF=unit-token
start_gateway() { :; }
stop_gateway() { :; }
node() {
  if [ "$1" = scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs ] && [ "$2" = wait ]; then return 0; fi
  if [ "$1" = scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs ] && [ "$2" = probe ]; then
    test "$UNIT_SCENARIO" = cron-requester-admission || return 90
    test "$3" = "$OPENCLAW_STATE_DIR/git-install/openclaw" || return 91
    test "$UNIT_AUTH_STATUS" = 0 || return "$UNIT_AUTH_STATUS"
    cat "$UNIT_ROOT/probe.json"
    return 0
  fi
  "$UNIT_NODE" "$@"
}
openclaw_e2e_maybe_timeout() {
  shift
  if [ "$3" = update ] && [ "$4" = status ]; then cat "$UNIT_ROOT/status.json"; return 0; fi
  if [ "$3" = gateway ] && [ "$4" = probe ]; then
    test "$UNIT_SCENARIO" = base || return 92
    cat "$UNIT_ROOT/probe.json"
    return 0
  fi
  "$@"
}
${source.slice(start, end)}
activate_pending_update "$UNIT_ROOT/update.json" "2026.12.6" "" "$UNIT_ROOT/candidate.json"
`,
      ],
      {
        ...process.env,
        UNIT_ROOT: root,
        UNIT_SCENARIO: scenario,
        UNIT_AUTH_STATUS: authStatus,
        UNIT_NODE: process.execPath,
      },
      10_000,
    );
    if (succeeds) {
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(
        JSON.parse(readFileSync(path.join(root, "pending-activation.json"), "utf8")),
      ).toMatchObject({ status: "passed", runId: prepared.runId });
    } else {
      expect(result.status).not.toBe(0);
    }
  },
);

it.skipIf(process.platform === "win32").each([
  ["dfd1af4", "candidate-build", "Published job disappeared"],
  ["dfd1af4f", "candidate-build", "Serving Gateway commit differs"],
  ["dfd1af4f47939828f9d7ea9cd48bf8777d4580a4", "candidate-build", "Serving Gateway commit differs"],
  ["dfd1af", "candidate-build", "Serving Gateway commit differs"],
  ["DFD1AF4", "candidate-build", "Serving Gateway commit differs"],
  ["0000000", "candidate-build", "Serving Gateway commit differs"],
  ["not-hex", "candidate-build", "Serving Gateway commit differs"],
  [null, "candidate-build", "Serving Gateway commit differs"],
  ["dfd1af4", "other-build", "Serving Gateway buildId differs"],
  ["dfd1af4", null, "Serving Gateway buildId differs"],
] as const)(
  "checks the authenticated serving identity before cron proof (%s/%s)",
  (commit, buildId, failure) => {
    const root = tempDirs.make("cron-requester-build-");
    const packageRoot = path.join(root, "package");
    const state = path.join(root, "state");
    mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    mkdirSync(path.join(packageRoot, "node_modules/ws"), { recursive: true });
    mkdirSync(path.join(state, "state"), { recursive: true });
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
    writeFileSync(
      path.join(packageRoot, "dist/build-info.json"),
      JSON.stringify({
        version: "2026.12.6",
        commit: "dfd1af4f47939828f9d7ea9cd48bf8777d4580a4",
        buildId: "candidate-build",
      }),
    );
    writeFileSync(
      path.join(root, "cron-requester-fixture.json"),
      JSON.stringify({ jobId: "missing-job" }),
    );
    const db = new DatabaseSync(path.join(state, "state/openclaw.sqlite"));
    try {
      db.exec(
        "CREATE TABLE cron_jobs(job_id TEXT, job_json TEXT, state_json TEXT, enabled INTEGER)",
      );
    } finally {
      db.close();
    }
    writeFileSync(
      path.join(packageRoot, "node_modules/ws/index.js"),
      `
const { EventEmitter } = require("node:events");
module.exports = class WebSocket extends EventEmitter {
  static CLOSED = 3;
  constructor() {
    super();
    this.readyState = 1;
    queueMicrotask(() => this.emit("message", JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "fixture" } })));
  }
  send(text) {
    const request = JSON.parse(text);
    const payload = { auth: { scopes: ["operator.read", "operator.sessions.read", "operator.sessions.write", "operator.cron"] }, server: JSON.parse(process.env.UNIT_SERVER) };
    queueMicrotask(() => this.emit("message", JSON.stringify({ type: "res", id: request.id, ok: true, payload })));
  }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
};
`,
    );
    const result = runProcess(
      process.versions.bun ? "node" : process.execPath,
      ["scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs", "prove", packageRoot],
      {
        ...process.env,
        UNIT_SERVER: JSON.stringify({ version: "2026.12.6", commit, buildId }),
        OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
        OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: path.join(state, "config.json"),
      },
      10_000,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(failure);
  },
);

it.skipIf(process.platform === "win32").each([false, true])(
  "settles controlled Control UI toggles through the matching RPC (rejected pause: %s)",
  (rejectPause) => {
    const root = tempDirs.make("cron-requester-ui-");
    const packageRoot = path.join(root, "package");
    const state = path.join(root, "state");
    mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    mkdirSync(path.join(state, "state"), { recursive: true });
    const installed = {
      version: "2026.12.6",
      commit: "dfd1af4f47939828f9d7ea9cd48bf8777d4580a4",
      buildId: "candidate-build",
    };
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
    writeFileSync(path.join(packageRoot, "dist/build-info.json"), JSON.stringify(installed));
    writeFileSync(
      path.join(root, "cron-requester-fixture.json"),
      JSON.stringify({ jobId: "saved-job", profileId: "profile", effects: 0 }),
    );
    writeFileSync(
      path.join(root, "cron-requester-service.json"),
      JSON.stringify({ requests: 0, effects: 0, authorityResults: [] }),
    );
    const db = new DatabaseSync(path.join(state, "state/openclaw.sqlite"));
    try {
      db.exec(
        "CREATE TABLE cron_jobs(job_id TEXT, job_json TEXT, state_json TEXT, enabled INTEGER)",
      );
      db.prepare("INSERT INTO cron_jobs VALUES (?, ?, ?, ?)").run(
        "saved-job",
        JSON.stringify({
          createdActor: { type: "human", source: "profile", id: "profile" },
          ownerProfileId: "profile",
        }),
        "{}",
        1,
      );
    } finally {
      db.close();
    }
    const preload = path.join(root, "preload.mjs");
    writeFileSync(
      preload,
      `
import { registerHooks } from "node:module";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
const root = process.env.UNIT_ROOT;
const scopes = ["operator.read", "operator.sessions.read", "operator.sessions.write", "operator.cron"];
const refusal = "I did not run this automation. The automation’s original Gateway access wasn’t saved, so it can’t be checked. Open it on the Automations page and enable it again while signed in.";
const db = new DatabaseSync(path.join(root, "state/state/openclaw.sqlite"));
let enabled = true, checked = true, revision = "initial", lastRunAtMs;
let uiSocket, clickCount = 0, nextId = 0, enabledReads = 0, enabledRenderObserved = false;
const events = [];
const saveEvents = () => fs.writeFileSync(path.join(root, "events.json"), JSON.stringify(events));
const hello = { auth: { scopes }, server: { version: "2026.12.6", commit: "dfd1af4", buildId: "candidate-build" } };
const get = () => ({ id: "saved-job", enabled, configRevision: revision, state: lastRunAtMs ? { lastRunAtMs, lastRunStatus: "error", lastError: refusal } : {} });
const emit = (socket, event, frame) => socket.emit(event, event === "message" ? JSON.stringify(frame) : { payload: JSON.stringify(frame) });
class WebSocket extends EventEmitter {
  static CLOSED = 3;
  constructor() { super(); this.readyState = 1; queueMicrotask(() => emit(this, "message", { type: "event", event: "connect.challenge", payload: { nonce: "fixture" } })); }
  send(text) {
    const request = JSON.parse(text);
    let payload;
    if (request.method === "connect") payload = hello;
    else if (request.method === "cron.get") {
      if (clickCount === 2 && enabled && ++enabledReads > 1) {
        queueMicrotask(() => emit(this, "message", { type: "res", id: request.id, ok: false, error: { message: enabledRenderObserved ? "FIXTURE_AFTER_AUTHENTICATED_ENABLE" : "FIXTURE_RENDER_NOT_OBSERVED" } }));
        return;
      }
      payload = get();
    } else if (request.method === "cron.run" && !lastRunAtMs) { lastRunAtMs = 1; payload = {}; }
    else throw Error("Unexpected fixture RPC " + request.method);
    queueMicrotask(() => emit(this, "message", { type: "res", id: request.id, ok: true, payload }));
  }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
}
function click() {
  const next = !checked, id = "toggle-" + ++nextId;
  clickCount++;
  events.push({ event: "click", enabled: next, checked }); saveEvents();
  const params = { id: "saved-job", expectedConfigRevision: revision, patch: { enabled: next } };
  emit(uiSocket, "framesent", { type: "req", id, method: "cron.update", params });
  setTimeout(() => {
    if (!next && process.env.UNIT_REJECT_PAUSE === "true") {
      events.push({ event: "rejected", enabled: next }); saveEvents();
      emit(uiSocket, "framereceived", { type: "res", id, ok: false, error: { message: "PAUSE_REJECTED" } });
      return;
    }
    enabled = next; revision = next ? "enabled" : "paused";
    const job = { createdActor: { type: "human", source: "profile", id: "profile" }, ownerProfileId: "profile", ...(next ? { operatorSource: { source: { kind: "gateway", snapshot: { profileId: "profile", scopes } } } } : {}) };
    db.prepare("UPDATE cron_jobs SET job_json = ?, enabled = ? WHERE job_id = ?").run(JSON.stringify(job), next ? 1 : 0, "saved-job");
    events.push({ event: "committed", enabled: next }); saveEvents();
    emit(uiSocket, "framereceived", { type: "res", id, ok: true, payload: get() });
    if (!next) setTimeout(() => { checked = false; events.push({ event: "rendered", enabled: false }); saveEvents(); }, 20);
  }, 20);
}
async function isChecked() {
  if (clickCount === 2 && enabled && !enabledRenderObserved) {
    enabledRenderObserved = true;
    events.push({ event: "enabled-render-read", checked }); saveEvents();
    checked = true;
    events.push({ event: "rendered", enabled: true }); saveEvents();
  }
  return checked;
}
const toggle = { waitFor: async () => {}, isChecked, click: async () => click(), uncheck: async () => { click(); throw Error("Clicking the checkbox did not change its state"); }, check: async () => { click(); throw Error("Clicking the checkbox did not change its state"); } };
let onSocket;
const page = { on: (event, callback) => { if (event === "websocket") onSocket = callback; }, goto: async () => { uiSocket = new EventEmitter(); onSocket(uiSocket); emit(uiSocket, "framesent", { type: "req", id: "hello", method: "connect" }); emit(uiSocket, "framereceived", { type: "res", id: "hello", ok: true, payload: hello }); }, locator: (selector) => selector.includes("cron-toggle-enabled") ? toggle : { click: async () => {}, textContent: async () => refusal }, screenshot: async () => {}, reload: async () => {} };
globalThis.__cronUiFixture = { WebSocket, chromium: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } };
const ws = pathToFileURL(path.join(root, "ws.cjs")).href;
const browser = pathToFileURL(path.join(root, "browser.cjs")).href;
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier === "ws") return { url: ws, shortCircuit: true }; if (specifier === "playwright-core") return { url: browser, shortCircuit: true }; return nextResolve(specifier, context); } });
`,
    );
    writeFileSync(
      path.join(root, "ws.cjs"),
      "module.exports = globalThis.__cronUiFixture.WebSocket;\n",
    );
    writeFileSync(
      path.join(root, "browser.cjs"),
      "module.exports = { chromium: globalThis.__cronUiFixture.chromium };\n",
    );
    const result = runProcess(
      process.versions.bun ? "node" : process.execPath,
      [
        "--import",
        preload,
        "scripts/e2e/lib/upgrade-survivor/cron-requester-admission.mjs",
        "prove",
        packageRoot,
      ],
      {
        ...process.env,
        UNIT_ROOT: root,
        UNIT_REJECT_PAUSE: String(rejectPause),
        OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
        OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: path.join(state, "config.json"),
      },
      10_000,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      rejectPause ? "PAUSE_REJECTED" : "FIXTURE_AFTER_AUTHENTICATED_ENABLE",
    );
    const updates = JSON.parse(
      readFileSync(path.join(root, "cron-requester-ui-updates.json"), "utf8"),
    );
    expect(updates.map((item: { ok: boolean }) => item.ok)).toEqual(
      rejectPause ? [false] : [true, true],
    );
    const events = JSON.parse(readFileSync(path.join(root, "events.json"), "utf8"));
    expect(
      events
        .filter((item: { event: string }) => item.event === "click")
        .map((item: { enabled: boolean }) => item.enabled),
    ).toEqual(rejectPause ? [false] : [false, true]);
    expect(
      events.filter((item: { event: string }) => item.event === "enabled-render-read"),
    ).toEqual(rejectPause ? [] : [{ event: "enabled-render-read", checked: false }]);
  },
);

it("builds every roles, requester, target and payload cell once with its creation surface", () => {
  const cells = [...matrixCells("off"), ...matrixCells("on")];
  expect(cells).toHaveLength(160);
  expect(new Set(cells.map((cell) => cell.id)).size).toBe(160);
  const surface = (requester: string, target: string) =>
    cells.find((cell) => cell.requester === requester && cell.target === target)?.surface;
  expect(surface("owner-profile", "isolated")).toBe("control-ui-rpc");
  expect(surface("member-profile", "isolated")).toBe("control-ui-chat-tool");
  expect(surface("member-profile", "current")).toBe("control-ui-chat-tool");
  expect(surface("gateway-owner", "main")).toBe("cli");
  expect(surface("gateway-owner", "session")).toBe("control-ui-chat-tool");
  expect(surface("channel", "isolated")).toBe("telegram-chat-tool");
  expect(surface("none", "main")).toBe("plugin-service");
  const trigger = cells.find((cell) => cell.payload === "trigger" && cell.target === "session")!;
  const job = matrixJob(trigger, "agent:main:dashboard:abc");
  expect(job.sessionTarget).toBe("session:agent:main:dashboard:abc");
  expect(job.trigger).toEqual({ script: "return { fire: true };" });
  expect(job.payload).toMatchObject({ kind: "agentTurn" });
  expect(matrixJob({ ...trigger, payload: "script" }, "x").payload).toMatchObject({
    kind: "script",
    toolsAllow: ["sessions_list", "gateway"],
  });
});

it.each([
  [{ sessions: [] }, { path: "cron.enabled", value: true }, true, true],
  [
    { sessions: [] },
    new Error("I did not run gateway. It needs the Gateway owner's authority"),
    true,
    false,
  ],
  [new Error("sessions_list is not defined"), new Error("gateway is not defined"), false, false],
])("reports the script authority witness (%#)", async (requester, owner, req, own) => {
  const id = "on.member-profile.isolated.script";
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const tool = (value: unknown) => async () => {
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  const run = new AsyncFunction("sessions_list", "gateway", witnessScript(id));
  const result = await run(tool(requester), tool(owner));
  expect(result.result.outcome).toBe("done");
  expect(result.state.witness).toBe(result.result.summary);
  expect(scriptWitness(JSON.stringify({ entries: [result] }), id)).toMatchObject({
    requester: req,
    owner: own,
  });
  expect(
    scriptWitness(JSON.stringify({ entries: [result] }), "on.member-profile.main.script"),
  ).toBe(undefined);
});

it.each([
  [{ operatorSource: { source: { kind: "gateway" } } }, "operator-source"],
  [{ toolsAllowProvenance: { channelRequester: { channel: "telegram" } } }, "channel"],
  [{ createdActor: { type: "human", source: "profile", id: "p" } }, "profile"],
  [{ ownerProfileId: "p" }, "profile"],
  [{ createdActor: { type: "agent", id: "main" } }, "unknown"],
  [{}, "unknown"],
])("reads the requester a stored job resolves to (%#)", (job, kind) => {
  expect(storedRequesterKind(job)).toBe(kind);
});

it("schedules inbox jobs from the installed plugin's Gateway service", async () => {
  const root = tempDirs.make("cron-matrix-plugin-");
  const entry = path.join(root, "index.mjs");
  const source = matrixPluginSource.replace(
    /^import \{ definePluginEntry \} from .*$/mu,
    "const definePluginEntry = (entry) => entry;",
  );
  expect(source).not.toBe(matrixPluginSource);
  writeFileSync(entry, source);
  const plugin = (await import(entry)).default;
  let service: { start: (ctx: unknown) => void; stop: () => void } | undefined;
  plugin.register({ registerService: (value: typeof service) => (service = value) });
  const added: unknown[] = [];
  const cron = {
    add: async (job: { name: string }) => {
      added.push(job);
      if (job.name === "bad") {
        throw new Error("refused");
      }
      return { id: `job-${added.length}` };
    },
  };
  const inbox = path.join(root, "cron-matrix-plugin");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(
    path.join(inbox, "requests.json"),
    JSON.stringify({ a: { name: "good" }, b: { name: "bad" } }),
  );
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root;
  try {
    service!.start({ getCron: () => cron, stateDir: root });
    await expect
      .poll(() => {
        try {
          return JSON.parse(readFileSync(path.join(inbox, "results.json"), "utf8"));
        } catch {
          return undefined;
        }
      })
      .toEqual({ ready: true, a: { jobId: "job-1" }, b: { error: "refused" } });
  } finally {
    service!.stop();
    if (previous === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previous;
    }
  }
  expect(added).toEqual([
    { agentId: "main", name: "good" },
    { agentId: "main", name: "bad" },
  ]);
});

it("calls only offered tools and records the rest as not offered", () => {
  const requested = [
    { name: "session_project", arguments: {} },
    { name: "gateway", arguments: {} },
  ];
  const both = new Set(["session_project", "gateway"]);
  expect(relayPlan(requested, both, []).next?.name).toBe("session_project");
  expect(relayPlan(requested, both, ["a"]).next?.name).toBe("gateway");
  expect(relayPlan(requested, both, ["a", "b"]).outcomes).toEqual(["a", "b"]);
  const capped = relayPlan(requested, new Set(["session_project"]), ['{"projects":[]}']);
  expect(capped.next).toBeUndefined();
  expect(relayWitness(capped.outcomes!)).toMatchObject({ requester: true, owner: false });
  expect(relayPlan(requested, new Set(), []).outcomes).toHaveLength(2);
  expect(relayPlan([], both, []).outcomes).toEqual([]);
});

it("classifies occurrences against the head's refusal causes", () => {
  const causes = readRefusalCauses(readFileSync("src/gateway/operator-refusal.ts", "utf8"));
  const unsaved = causes.find((item) => item.cause === "automation-requester-source-required");
  expect(unsaved).toBeDefined();
  const refusal = `I did not run this automation. ${unsaved!.why} Any next step.`;
  const ok = { lastRunStatus: "ok" };
  expect(
    classifyOccurrence(
      { settled: true, state: { lastRunStatus: "error", lastError: refusal } },
      causes,
    ),
  ).toEqual({ outcome: "refused", cause: "automation-requester-source-required" });
  expect(
    classifyOccurrence(
      { settled: true, state: { lastRunStatus: "error", lastError: "I did not run it. Novel." } },
      causes,
    ).cause,
  ).toMatch(/^unlisted refusal: /u);
  expect(
    classifyOccurrence({
      settled: true,
      state: { lastRunStatus: "error", lastError: "provider down" },
    }),
  ).toEqual({ outcome: "error", cause: "provider down" });
  expect(
    classifyOccurrence({
      settled: true,
      state: ok,
      witness: { requester: true, owner: true, detail: "" },
    }).outcome,
  ).toBe("admitted");
  expect(
    classifyOccurrence({
      settled: true,
      state: ok,
      witness: { requester: true, owner: false, detail: "" },
    }).outcome,
  ).toBe("capped");
  expect(classifyOccurrence({ settled: true, state: ok, effects: 0 }).outcome).toBe("no-effect");
  expect(classifyOccurrence({ settled: true, state: ok, effects: 1 }).outcome).toBe("inconclusive");
  expect(classifyOccurrence({ settled: false }).outcome).toBe("no-run");
  expect(classifyOccurrence({ settled: false, rejected: refusal }, causes).outcome).toBe("refused");
  expect(classifyOccurrence({ settled: false, rejected: "already running" }).outcome).toBe(
    "not-started",
  );
});

it("reads only the current turn and its tool results from the relay transcript", () => {
  const { prompt, results } = turnOf([
    { role: "system", content: "system prompt" },
    { role: "user", content: "CRM-EFFECT:old" },
    { role: "assistant", content: "done" },
    { role: "user", content: [{ type: "text", text: "CRM-EFFECT:new" }] },
    { role: "assistant", tool_calls: [{ id: "call_0" }] },
    { role: "tool", content: '{"projects":[]}' },
    { role: "assistant", tool_calls: [{ id: "call_1" }] },
    { role: "tool", content: "I did not run gateway. It needs the Gateway owner's authority" },
  ]);
  expect(prompt).toBe("CRM-EFFECT:new");
  expect(relayWitness(results)).toMatchObject({ requester: true, owner: false });
  expect(relayWitness(['{"projects":[]}', '{"path":"cron.enabled","value":true}'])).toMatchObject({
    requester: true,
    owner: true,
  });
});

it.each([
  ["refused", false, true],
  ["admitted", true, false],
  ["admitted", false, true],
])(
  "gates the matrix on refusals and security rows (after %s, rows complete %s)",
  (after, complete, failed) => {
    const security = [
      { name: "a", expected: "capped", observed: "capped", pass: true },
      { name: "b", expected: "refused", observed: "refused", pass: true },
      { name: "c", expected: "refused", observed: "refused", pass: true },
    ];
    const report = renderMatrixReport([
      {
        lane: "off",
        baselineVersion: "2026.12.11",
        head: "2026.12.15 (abc)",
        security: complete ? security : security.slice(0, 2),
        cells: [
          {
            ...matrixCells("off")[0],
            created: { jobId: "a" },
            baseline: { outcome: "admitted", cause: "owner-level tool allowed" },
            after: { outcome: after, cause: "automation-requester-source-required" },
          },
          { ...matrixCells("off")[1], created: { error: "invalid | target" } },
        ],
      },
    ]);
    expect(report.text.split("\n")[0]).toBe(
      `ran-on-12.11 & refused-after-upgrade = ${after === "refused" ? 1 : 0}`,
    );
    expect(report.text).toContain("not created: invalid \\| target");
    expect(report.failed).toBe(failed);
  },
);

it("fails the matrix when a cell was not built the way its row claims", () => {
  const security = ["a", "b", "c"].map((name) => ({
    name,
    expected: "refused",
    observed: "refused",
    pass: true,
  }));
  const none = matrixCells("off").find((cell) => cell.requester === "none")!;
  const report = renderMatrixReport([
    {
      lane: "off",
      baselineVersion: "2026.12.11",
      security,
      cells: [
        {
          ...none,
          created: { jobId: "a", harness: true, error: '12.11 recorded requester "profile"' },
          baselineStored: { requesterKind: "profile" },
          baseline: { outcome: "admitted", cause: "owner-level tool allowed" },
          after: { outcome: "admitted", cause: "owner-level tool allowed" },
        },
      ],
    },
  ]);
  expect(report.text.split("\n")[0]).toBe("ran-on-12.11 & refused-after-upgrade = 0");
  expect(report.text).toContain("harness misses = 1");
  expect(report.text).toContain("| plugin-service | profile | admitted (harness miss:");
  expect(report.failed).toBe(true);
});

it.skipIf(process.platform === "win32").each([0, 1])(
  "drives the 12.11 matrix through update, rotation and report (report exit %s)",
  (reportExit) => {
    const root = tempDirs.make("cron-matrix-driver-");
    const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
    const start = source.indexOf(
      '\nif [ "$SCENARIO" = "cron-requester-admission" ] && [ "$baseline_version" = "2026.12.11" ]; then\n',
    );
    const end = source.indexOf('\nif [ "$SCENARIO" = "cron-requester-admission" ]; then\n', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const result = runProcess(
      "/bin/bash",
      [
        "-c",
        `set -eu
SCENARIO=cron-requester-admission
baseline_version=2026.12.11
OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT="$UNIT_ROOT"
ARTIFACT_ROOT="$UNIT_ROOT"
BASELINE_DOCTOR_LOG="$UNIT_ROOT/doctor.log"
COMMAND_TIMEOUT=900s
CANDIDATE_SPEC="$UNIT_ROOT/candidate.tgz"
package_root() { printf '%s\\n' "$UNIT_ROOT/package"; }
node() {
  case "$2" in
    matrix-serve) mkdir -p "$UNIT_ROOT/cron-matrix"; printf '{}\\n' >"$UNIT_ROOT/cron-matrix/service.json" ;;
    matrix-report) printf 'matrix-report %s\\n' "$3" >>"$UNIT_ROOT/events"; return "$UNIT_REPORT" ;;
    *) return 1 ;;
  esac
}
phase() { printf '%s %s\\n' "$1" "\${OPENCLAW_SKIP_CHANNELS:-unset}" >>"$UNIT_ROOT/events"; }
openclaw_e2e_stop_process() { :; }
${source.slice(start, end)}
echo unreachable >>"$UNIT_ROOT/events"`,
      ],
      { ...process.env, UNIT_ROOT: root, UNIT_REPORT: String(reportExit) },
      10_000,
    );
    expect(result.status, result.stdout + result.stderr).toBe(reportExit);
    const events = readFileSync(path.join(root, "events"), "utf8").trim().split("\n");
    expect(events).toEqual([
      "cron-matrix-published-package unset",
      "cron-matrix-configure unset",
      "cron-matrix-plugin-install unset",
      "cron-matrix-baseline-doctor unset",
      "cron-matrix-baseline-start 0",
      "cron-matrix-baseline-seed unset",
      "cron-matrix-baseline-stop unset",
      "resolve-cron-matrix-candidate unset",
      "cron-matrix-candidate-package unset",
      "cron-matrix-candidate-update unset",
      "cron-matrix-installed-package unset",
      "cron-matrix-candidate-start 0",
      "cron-matrix-candidate-startup unset",
      "cron-matrix-fire unset",
      "cron-matrix-candidate-stop unset",
      "cron-matrix-rotate unset",
      "cron-matrix-rotated-start 0",
      "cron-matrix-invalid-source unset",
      "cron-matrix-rotated-stop unset",
      `matrix-report ${root}`,
    ]);
  },
);
