import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBuildSmokeEnv } from "../../../lib/build-smoke-env.mts";
import {
  readSqliteTranscriptPayload,
  sqliteTranscriptPayloadColumns,
} from "../../../lib/sqlite-transcript-payload.mjs";
import { FAILURE_HISTORY_SOURCES } from "../../../lib/upgrade-survivor-policy.mjs";
import { readDatabase } from "./observations.mjs";

function captureLegacySessionSources(stateDir) {
  const directory = path.join(stateDir, "agents", "main", "sessions");
  const sources = Object.fromEntries(
    fs.readdirSync(directory).map((name) => [
      name,
      createHash("sha256")
        .update(fs.readFileSync(path.join(directory, name)))
        .digest("hex"),
    ]),
  );
  assert(
    sources["sessions.json"],
    `Legacy session seed missing: ${path.join(directory, "sessions.json")}`,
  );
  return sources;
}

function usesMissingPathFixture() {
  return process.env.OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED === "1";
}

function fixturePath() {
  return path.join(
    process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT,
    "missing-load-path/fixture.json",
  );
}

export function recordLegacySessionSources(stateDir) {
  if (!usesMissingPathFixture()) {
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath(), "utf8"));
  fixture.legacySessionSources = captureLegacySessionSources(stateDir);
  fs.writeFileSync(fixturePath(), `${JSON.stringify(fixture, null, 2)}\n`);
}

export function assertLegacySessionSourceDisposition(legacyStorePath, source) {
  if (!usesMissingPathFixture()) {
    assert(
      !fs.existsSync(legacyStorePath),
      `legacy sessions.json survived migration: ${legacyStorePath}`,
    );
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath(), "utf8"));
  assert.notEqual(source, "file", "Retained legacy sources must have canonical SQLite sessions");
  const stateDir = path.dirname(path.dirname(legacyStorePath));
  const directory = path.join(stateDir, "agents", "main", "sessions");
  let archivedMoves;
  for (const [name, expectedHash] of Object.entries(fixture.legacySessionSources)) {
    const sourcePath = path.join(directory, name);
    const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (fs.existsSync(sourcePath) && digest(sourcePath) === expectedHash) {
      continue;
    }
    if (!archivedMoves) {
      const runsDir = path.join(stateDir, "session-sqlite-migration-runs");
      archivedMoves = fs.existsSync(runsDir)
        ? fs
            .readdirSync(runsDir)
            .filter((entry) => entry.endsWith(".json"))
            .flatMap((entry) => {
              const run = JSON.parse(fs.readFileSync(path.join(runsDir, entry), "utf8"));
              if (!run.completedAt || run.failedAt) {
                return [];
              }
              return run.targets.flatMap((target) =>
                target.validationBeforeArchive === "passed" ? (target.completedMoves ?? []) : [],
              );
            })
        : [];
    }
    assert(
      archivedMoves.some(
        (move) =>
          move.sourcePath === sourcePath &&
          fs.existsSync(move.archivePath) &&
          digest(move.archivePath) === expectedHash,
      ),
      `Seeded legacy session source is missing or changed in both live and validated archives: ${sourcePath}`,
    );
  }
}

function failureHistoryVersion() {
  const version = process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION;
  const scenario = process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO;
  const enabled =
    process.env.OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE === "1" &&
    (scenario === "base" || scenario === "saved-notice-history") &&
    process.env.OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND === "tarball" &&
    Object.hasOwn(FAILURE_HISTORY_SOURCES, version ?? "");
  if (scenario === "saved-notice-history") {
    assert(
      enabled,
      "saved-notice-history requires a source-bound published baseline and candidate tarball",
    );
  }
  return enabled ? version : undefined;
}

function failureHistoryArtifact(name) {
  const root = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT;
  assert(root, "saved-notice artifact root missing");
  return path.join(root, `saved-notice-${name}.json`);
}

function writeFailureHistoryArtifact(name, value) {
  value = { scenario: process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO, ...value };
  fs.writeFileSync(failureHistoryArtifact(name), `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
}

function readFailureHistoryFixture() {
  const fixture = JSON.parse(fs.readFileSync(failureHistoryArtifact("fixture"), "utf8"));
  assert.equal(fixture.scenario, process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO);
  assert.equal(fixture.baselineVersion, failureHistoryVersion());
  assert.equal(fixture.sourceCommit, FAILURE_HISTORY_SOURCES[fixture.baselineVersion]);
  assert.deepEqual(
    fixture.cases.map(({ name }) => name),
    [
      "unknown",
      "text-only-manual",
      ...(fixture.baselineVersion === "2026.12.14"
        ? ["auth", "billing", "manual", "retry-only"]
        : []),
    ],
    "saved-notice fixture cases missing, duplicated, or reordered",
  );
  return fixture;
}

export function seedLegacyFailureHistory(stateDir) {
  const version = failureHistoryVersion();
  if (!version) {
    return;
  }
  const directory = path.join(stateDir, "agents", "main", "sessions");
  const storePath = path.join(directory, "sessions.json");
  const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const specimens = [
    { name: "unknown", diagnostic: "Synthetic unclassified provider failure.", partial: true },
    {
      name: "text-only-manual",
      diagnostic: "Authentication expired. Ask an administrator to reconnect the account.",
    },
  ];
  if (version === "2026.12.14") {
    specimens.push(
      {
        name: "auth",
        cause: { provider: "openai", failoverReason: "auth" },
        actions: ["open_models"],
      },
      {
        name: "billing",
        cause: { provider: "openai", failoverReason: "billing" },
        actions: ["choose_model", "open_models"],
      },
      {
        name: "manual",
        cause: { provider: "openai", code: "harness_update_required" },
        actions: ["start_new_session"],
      },
      { name: "retry-only", cause: { provider: "openai", failoverReason: "overloaded" } },
    );
  }
  const cases = specimens.map((specimen, index) => {
    const sessionId = `upgrade-notice-${specimen.name}`;
    const sessionKey = `agent:main:${sessionId}`;
    const runId = `${sessionId}-run`;
    const timestamp = "2026-09-01T00:00:00.000Z";
    const diagnostic = `SYNTHETIC_NOTICE_DIAGNOSTIC_${specimen.name}: ${specimen.diagnostic ?? "Synthetic classified failure."}`;
    const content =
      version === "2026.9.37"
        ? `This turn ended before a reply: ${diagnostic}`
        : version === "2026.10.35"
          ? `Your request couldn't be completed: ${diagnostic}`
          : specimen.name === "manual"
            ? "This harness must be updated before continuing."
            : specimen.name === "text-only-manual"
              ? "The managed worktree was removed before this run could start. Select an available worktree or create a new one."
              : "Your request couldn't be completed.";
    const events = [
      {
        type: "message",
        id: `${sessionId}-user`,
        parentId: null,
        timestamp,
        message: {
          role: "user",
          content: "Synthetic upgrade-history request.",
          timestamp: Date.parse(timestamp),
        },
      },
    ];
    const partial = specimen.partial ? "The first synthetic step completed." : undefined;
    if (partial) {
      events.push({
        type: "message",
        id: `${sessionId}-partial`,
        parentId: events.at(-1).id,
        timestamp,
        message: {
          role: "assistant",
          content: [{ type: "text", text: partial }],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5.5",
          timestamp: Date.parse(timestamp),
          stopReason: "error",
          errorMessage: diagnostic,
          __openclaw: { runId },
        },
      });
    }
    events.push({
      type: "custom_message",
      customType: "run-failed-before-reply",
      content,
      display: true,
      ...(version !== "2026.9.37" ? { excludeFromContext: true } : {}),
      details: { runId, error: diagnostic, ...(specimen.cause ? { cause: specimen.cause } : {}) },
      id: `${sessionId}-receipt`,
      parentId: events.at(-1).id,
      timestamp,
    });
    const lines = events.map((event) => JSON.stringify(event));
    const sourcePath = path.join(directory, `${sessionId}.jsonl`);
    const bytes = `${JSON.stringify({ type: "session", id: sessionId })}\n${lines.join("\n")}\n`;
    assert(!Object.hasOwn(store, sessionKey), "saved-notice fixture would replace a session");
    fs.writeFileSync(sourcePath, bytes, { flag: "wx" });
    store[sessionKey] = {
      sessionId,
      sessionFile: sourcePath,
      modelProvider: "openai",
      model: "gpt-5.5",
      updatedAt: Date.parse(timestamp) + index,
    };
    return {
      name: specimen.name,
      sessionId,
      sessionKey,
      runId,
      sourcePath,
      lines,
      partial,
      diagnostic,
      content,
      cause: specimen.cause,
      actions: specimen.actions ?? [],
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  fs.writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
  writeFailureHistoryArtifact("fixture", {
    provenance:
      "Synthetic task-owned legacy JSONL data, shaped from published release source; not old-binary-generated failures.",
    baselineVersion: version,
    sourceCommit: FAILURE_HISTORY_SOURCES[version],
    cases,
  });
}

export function assertLegacyFailureHistory(stateDir, stage) {
  if (!failureHistoryVersion()) {
    return;
  }
  const fixture = readFailureHistoryFixture();
  if (stage === "baseline") {
    for (const specimen of fixture.cases) {
      assert.equal(
        createHash("sha256").update(fs.readFileSync(specimen.sourcePath)).digest("hex"),
        specimen.sha256,
      );
    }
  } else {
    readDatabase(path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"), (db) => {
      const query = db.prepare(
        `SELECT ${sqliteTranscriptPayloadColumns(db)} FROM transcript_events WHERE session_id = ? ORDER BY seq`,
      );
      for (const specimen of fixture.cases) {
        const payloads = query.all(specimen.sessionId).map(readSqliteTranscriptPayload);
        const ids = new Set(specimen.lines.map((line) => JSON.parse(line).id));
        const retained = payloads.filter((line) => ids.has(JSON.parse(line).id));
        assert.deepEqual(
          retained,
          specimen.lines,
          `saved diagnostics/output changed for ${specimen.name}`,
        );
      }
    });
  }
  writeFailureHistoryArtifact(`raw-${stage}`, {
    baselineVersion: fixture.baselineVersion,
    stage,
    cases: fixture.cases.map(({ name, lines, sha256 }) => ({
      name,
      originalFileSha256: sha256,
      eventsVerified: lines.length,
    })),
  });
}

async function withFailureHistoryClient(packageRoot, options, run) {
  const manifest = path.join(packageRoot, "package.json");
  assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).name, "openclaw");
  const build = JSON.parse(fs.readFileSync(path.join(packageRoot, "dist/build-info.json"), "utf8"));
  const installedRequire = createRequire(manifest);
  const { GatewayClient } = await import(
    pathToFileURL(installedRequire.resolve("openclaw/plugin-sdk/gateway-runtime")).href
  );
  let client;
  let timer;
  try {
    const hello = await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Saved-notice reader handshake timed out")),
        30_000,
      );
      client = new GatewayClient({
        url: "ws://127.0.0.1:18789",
        clientName: "cli",
        mode: "cli",
        role: "operator",
        scopes: ["operator.read"],
        ...options,
        onHelloOk: resolve,
        onConnectError: reject,
        onClose: () => reject(new Error("Saved-notice reader connection closed")),
      });
      client.start();
    });
    clearTimeout(timer);
    assert.equal(hello.server?.version, build.version);
    assert.equal(hello.server?.buildId, build.buildId);
    assert.equal(hello.auth?.role, "operator");
    assert.deepEqual(hello.auth.scopes, options.scopes ?? ["operator.read"]);
    return await run(client, hello);
  } finally {
    clearTimeout(timer);
    await client?.stopAndWait();
  }
}

async function prepareFailureHistoryReader(packageRoot) {
  const token = process.env.GATEWAY_AUTH_TOKEN_REF;
  assert(token, "Task bootstrap authority missing from reader setup");
  const displayName = `saved-notice-reader-${randomUUID()}`;
  const credential = await withFailureHistoryClient(
    packageRoot,
    {
      token,
      clientDisplayName: displayName,
    },
    async (_client, hello) => {
      assert.equal(hello.auth.method, "token");
      assert.equal(typeof hello.auth.deviceToken, "string");
      assert(
        hello.auth.deviceToken && hello.auth.deviceToken !== token,
        "Reader device token was not issued",
      );
      return { token: hello.auth.deviceToken, role: hello.auth.role, scopes: hello.auth.scopes };
    },
  );
  const device = await withFailureHistoryClient(
    packageRoot,
    {
      token,
      deviceIdentity: null,
      clientName: "gateway-client",
      mode: "backend",
      scopes: ["operator.admin"],
      sharedStateMode: "read-only",
    },
    async (client) => {
      const pairing = await client.request("device.pair.list", {}, { timeoutMs: 30_000 });
      const matches = pairing.paired.filter((entry) => entry.displayName === displayName);
      assert.equal(matches.length, 1, "Reader grant audit did not select exactly one new device");
      return matches[0];
    },
  );
  assert.equal(device.clientId, "cli");
  assert.equal(device.clientMode, "cli");
  assert.deepEqual(device.scopes, ["operator.read"]);
  assert.deepEqual(
    device.tokens?.map(({ role, scopes }) => ({ role, scopes })),
    [{ role: "operator", scopes: ["operator.read"] }],
    "Reader credential can do more than read",
  );
  assert(!device.tokens[0].revokedAtMs, "Reader grant was revoked");
  fs.writeFileSync(
    path.join(process.env.HOME, "reader.json"),
    JSON.stringify({
      ...credential,
      deviceId: device.deviceId,
    }),
    { flag: "wx", mode: 0o600 },
  );
  writeFailureHistoryArtifact("reader-grant", {
    baselineVersion: failureHistoryVersion(),
    deviceId: device.deviceId,
    role: credential.role,
    scopes: device.tokens[0].scopes,
    auditMethod: "device.pair.list",
    setupAuthMethod: "token",
    credentialKind: "paired-device-token",
    setupOnlyBootstrap: true,
  });
}

async function readFailureHistory(packageRoot) {
  assert(
    !process.env.GATEWAY_AUTH_TOKEN_REF &&
      !process.env.GATEWAY_AUTH_PASSWORD_REF &&
      !process.env.OPENCLAW_GATEWAY_TOKEN &&
      !process.env.OPENCLAW_GATEWAY_PASSWORD,
    "Bootstrap authority leaked into the reader environment",
  );
  assert(
    !fs.existsSync(process.env.OPENCLAW_CONFIG_PATH),
    "Reader unexpectedly has a Gateway config",
  );
  const credential = JSON.parse(
    fs.readFileSync(path.join(process.env.HOME, "reader.json"), "utf8"),
  );
  assert.equal(credential.role, "operator");
  assert.deepEqual(credential.scopes, ["operator.read"]);
  const grant = JSON.parse(fs.readFileSync(failureHistoryArtifact("reader-grant"), "utf8"));
  assert.equal(grant.deviceId, credential.deviceId);
  assert.deepEqual(grant.scopes, ["operator.read"]);
  const fixture = readFailureHistoryFixture();
  const deadline = Date.now() + 120_000;
  const results = [];
  await withFailureHistoryClient(
    packageRoot,
    {
      deviceToken: credential.token,
      sharedStateMode: "read-only",
    },
    async (client, hello) => {
      assert.equal(
        hello.auth.method,
        "device-token",
        "History reader did not authenticate with its restricted credential",
      );
      assert(
        hello.auth.deviceToken === credential.token,
        "Reader authenticated with a different device credential",
      );
      writeFailureHistoryArtifact("reader-auth", {
        baselineVersion: fixture.baselineVersion,
        deviceId: credential.deviceId,
        authMethod: hello.auth.method,
        role: hello.auth.role,
        scopes: hello.auth.scopes,
        explicitReadScopes: true,
        authenticatedCredentialMatchesGrant: true,
        bootstrapInEnvironment: false,
        gatewayConfigAbsent: true,
        server: { version: hello.server.version, buildId: hello.server.buildId },
      });
      for (const specimen of fixture.cases) {
        const remaining = deadline - Date.now();
        assert(remaining > 0, "saved-notice history probe exceeded two minutes");
        const history = await client.request(
          "chat.history",
          {
            sessionKey: specimen.sessionKey,
            limit: 20,
          },
          { timeoutMs: remaining },
        );
        assert(
          Buffer.byteLength(JSON.stringify(history)) <= 2 * 1024 * 1024,
          "Saved-notice history response exceeds two MiB",
        );
        assert.equal(history.sessionId, specimen.sessionId);
        assert(Array.isArray(history.messages), "saved-notice history messages missing");
        const notices = history.messages.filter(
          (message) => message.openclawRunError?.runId === specimen.runId,
        );
        assert.equal(
          notices.length,
          specimen.actions.length ? 1 : 0,
          `saved-notice visibility changed for ${specimen.name}`,
        );
        if (specimen.actions.length) {
          const notice = notices[0].openclawRunError;
          assert.equal(notice.summary, specimen.content);
          assert.deepEqual(notice.cause, specimen.cause);
          assert.deepEqual(notice.presentation?.recoveries, specimen.actions);
        } else {
          assert(
            !history.messages.some((message) => message.customType === "run-failed-before-reply"),
            `unclassified receipt displayed for ${specimen.name}`,
          );
        }
        const serialized = JSON.stringify(history.messages);
        assert(
          !serialized.includes("SYNTHETIC_NOTICE_DIAGNOSTIC_"),
          "raw diagnostic leaked into display history",
        );
        if (specimen.partial) {
          const partials = history.messages.filter(
            (message) =>
              message.role === "assistant" &&
              Array.isArray(message.content) &&
              message.content.some(
                (part) => part.type === "text" && part.text === specimen.partial,
              ),
          );
          assert.equal(partials.length, 1, "authored partial output disappeared or duplicated");
        }
        results.push({
          name: specimen.name,
          sessionId: history.sessionId,
          visibleNotices: notices.length,
          recoveries: notices[0]?.openclawRunError.presentation?.recoveries ?? [],
          partialRetained: Boolean(specimen.partial),
        });
      }
      assert.equal(
        results.length,
        fixture.cases.length,
        "saved-notice history coverage incomplete",
      );
      writeFailureHistoryArtifact("history", {
        baselineVersion: fixture.baselineVersion,
        cases: results,
      });
    },
  );
}

function recordFailureHistoryProcess(stage, response) {
  const directory = path.join(
    path.dirname(failureHistoryArtifact("rpc")),
    "diagnostics",
    "saved-notice-rpc",
  );
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [extension, content] of [
    ["out", response.stdout],
    ["err", response.stderr],
  ]) {
    fs.writeFileSync(path.join(directory, `${stage}.${extension}`), content ?? "", { mode: 0o600 });
  }
  const file = failureHistoryArtifact("rpc");
  const stages = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).stages : [];
  stages.push({
    stage,
    status: response.status,
    signal: response.signal,
    error: response.error
      ? { type: response.error.name, code: response.error.code, message: response.error.message }
      : null,
  });
  writeFailureHistoryArtifact("rpc", { baselineVersion: failureHistoryVersion(), stages });
}

export function assertLegacyFailureHistoryRpc([packageRoot]) {
  if (!failureHistoryVersion()) {
    return;
  }
  assert(
    packageRoot && process.env.OPENCLAW_STATE_DIR,
    "Saved-notice installed package/state missing",
  );
  const root = path.dirname(failureHistoryArtifact("fixture"));
  const home = fs.mkdtempSync(path.join(root, "saved-notice-reader-private-"));
  const env = createBuildSmokeEnv(home, {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    CI: "true",
    OPENCLAW_NO_ONBOARD: "1",
    OPENCLAW_NO_PROMPT: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
    OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: failureHistoryVersion(),
    OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE: "1",
    OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO,
    OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND: "tarball",
  });
  for (const stage of ["reader-setup", "reader-history"]) {
    const response = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), stage, packageRoot],
      {
        cwd: home,
        env:
          stage === "reader-setup"
            ? { ...env, GATEWAY_AUTH_TOKEN_REF: process.env.GATEWAY_AUTH_TOKEN_REF }
            : env,
        encoding: "utf8",
        timeout: stage === "reader-setup" ? 60_000 : 120_000,
        maxBuffer: 2 * 1024 * 1024,
        killSignal: "SIGKILL",
      },
    );
    recordFailureHistoryProcess(stage, response);
    assert(
      !response.error && response.status === 0,
      `saved-notice ${stage} failed; inspect saved-notice-rpc diagnostics`,
    );
  }
  assertLegacyFailureHistory(process.env.OPENCLAW_STATE_DIR, "post-history");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    assert(failureHistoryVersion(), "Saved-notice reader requires an exact source-bound cell");
    const [stage, packageRoot] = process.argv.slice(2);
    if (stage === "reader-setup") {
      await prepareFailureHistoryReader(packageRoot);
    } else {
      assert.equal(stage, "reader-history");
      await readFailureHistory(packageRoot);
    }
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        error: {
          type: error.name,
          code: error.code,
          message: String(error.message).split("\n")[0],
        },
      })}\n`,
    );
    process.exitCode = 1;
  }
}
