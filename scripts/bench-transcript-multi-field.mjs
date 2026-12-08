#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const header = "TMF_RESULT ";
const MiB = 1024 * 1024;
const script = fileURLToPath(import.meta.url);
const distIndexCache = new Map();
const distModuleCache = new Map();

function parseFlags(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      throw new Error("Expected named options");
    }
    const [key, inline] = arg.slice(2).split("=", 2);
    options[key] = inline ?? args[++index];
  }
  return options;
}

function scratchPaths(workspace) {
  const root = path.resolve(workspace ?? "");
  if (!root.startsWith("/tmp/transcript-multi-field-e2e-")) {
    throw new Error("Workspace must be under /tmp/transcript-multi-field-e2e-*");
  }
  for (const [name, value] of [
    ["HOME", process.env.HOME],
    ["state", process.env.OPENCLAW_STATE_DIR],
    ["config", process.env.OPENCLAW_CONFIG_PATH],
  ]) {
    const resolved = path.resolve(value ?? "");
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error(name + " is outside the isolated workspace");
    }
  }
  return root;
}

function config() {
  return {
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {} },
    },
    plugins: { enabled: false },
  };
}

function sessionKey(sample) {
  return "agent:main:dashboard:tmf-" + sample;
}

function sessionId(sample) {
  return "tmf-" + sample;
}

function sessionEvents(sample, turns, payloadBytes) {
  const start = Date.UTC(2026, 10, 1, 12, 0, 0);
  const body = "x".repeat(payloadBytes);
  let parentId = null;
  return (function* () {
    yield { type: "session", id: sessionId(sample), version: 3 };
    for (let index = 0; index < turns; index += 1) {
      const at = start + index * 2_000;
      const userId = "u-" + sample + "-" + index;
      const answerId = "a-" + sample + "-" + index;
      yield {
        type: "message",
        id: userId,
        parentId,
        message: { role: "user", content: "synthetic prompt", timestamp: at },
      };
      yield {
        type: "message",
        id: answerId,
        parentId: userId,
        message: {
          role: "assistant",
          content: body,
          timestamp: at + 1_000,
          durationMs: 250,
          provider: "fixture",
          model: "synthetic",
          usage: {
            input: 512,
            output: 64,
            totalTokens: 576,
            cost: { input: 0.001, output: 0.001, total: 0.002 },
          },
          __openclaw: { runId: "run-" + sample + "-" + index },
        },
      };
      parentId = answerId;
    }
  })();
}

function indexDist(root) {
  const distRoot = path.resolve(root, "dist");
  const cached = distIndexCache.get(distRoot);
  if (cached) {
    return cached;
  }
  const index = new Map();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(filename);
      } else if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
        const content = fs.readFileSync(filename, "utf8");
        const exports = new Map();
        for (const match of content.matchAll(/\bexport\s*\{([^}]+)\}/gu)) {
          for (const exportedItem of match[1].split(",")) {
            const parts = exportedItem.trim().split(/\s+as\s+/u);
            if (parts[0]) {
              exports.set(parts[0], parts[1] ?? parts[0]);
            }
          }
        }
        for (const match of content.matchAll(/^\/\/!src\/([^\r\n]+)$/gmu)) {
          const files = index.get(match[1]) ?? [];
          files.push({ filename, exports });
          index.set(match[1], files);
        }
      }
    }
  };
  if (!fs.existsSync(distRoot)) {
    throw new Error("Missing dist directory: " + distRoot);
  }
  visit(distRoot);
  const priority = (filename) => {
    const relative = path.relative(distRoot, filename);
    if (!relative.includes(path.sep)) {
      return 0;
    }
    if (
      relative.startsWith("config-doctor" + path.sep) ||
      relative.startsWith("state-retention" + path.sep)
    ) {
      return 2;
    }
    return 1;
  };
  for (const files of index.values()) {
    files.sort(
      (left, right) =>
        priority(left.filename) - priority(right.filename) ||
        left.filename.localeCompare(right.filename),
    );
  }
  distIndexCache.set(distRoot, index);
  return index;
}

async function importDist(root, relative, names) {
  const source = relative + ".ts";
  const candidates = indexDist(root).get(source) ?? [];
  const candidate = candidates.find((item) => names.every((name) => item.exports.has(name)));
  if (!candidate) {
    throw new Error(
      "Built dist source/export not found: src/" + source + " [" + names.join(", ") + "]",
    );
  }
  let namespace = distModuleCache.get(candidate.filename);
  if (!namespace) {
    namespace = await import(pathToFileURL(candidate.filename).href);
    distModuleCache.set(candidate.filename, namespace);
  }
  return Object.fromEntries(names.map((name) => [name, namespace[candidate.exports.get(name)]]));
}

async function seed(options) {
  const workspace = scratchPaths(options.workspace);
  const root = path.resolve(options.root);
  const turns = Number(options.turns ?? 100);
  const samples = Number(options.samples ?? 5);
  const payloadBytes = Number(options["payload-bytes"] ?? 3.5 * MiB);
  if (samples < 5 || turns < 2 || payloadBytes < MiB || payloadBytes > 3.5 * MiB) {
    throw new Error("Need at least 5 samples, 2 turns, and 1–3.5 MiB event payloads");
  }
  fs.mkdirSync(process.env.HOME, { recursive: true });
  fs.mkdirSync(process.env.OPENCLAW_STATE_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(process.env.OPENCLAW_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config()));

  const [agentDb, agentDbLifecycle, entry, writer, scopeApi, transaction, usageWorker] =
    await Promise.all([
      importDist(root, "state/openclaw-agent-db", ["openOpenClawAgentDatabase"]),
      importDist(root, "state/openclaw-agent-db-lifecycle", [
        "closeOpenClawAgentDatabaseByPathAsync",
      ]),
      importDist(root, "config/sessions/session-accessor.sqlite-entry-replace", [
        "replaceSessionEntrySync",
      ]),
      importDist(root, "config/sessions/session-accessor.sqlite-transcript-store", [
        "appendTranscriptEventsInTransaction",
      ]),
      importDist(root, "config/sessions/session-accessor.sqlite-scope", [
        "resolveSqliteTranscriptScope",
      ]),
      importDist(root, "infra/sqlite-transaction", ["runSqliteImmediateTransactionSync"]),
      importDist(root, "infra/session-cost-usage-worker-runtime", [
        "prepareUsageCostWorker",
        "runUsageCostWorker",
      ]),
    ]);
  const env = process.env;
  const database = agentDb.openOpenClawAgentDatabase({ agentId: "main", env });
  const storePath = database.path;
  let assistantRawBytesPerEvent = 0;
  try {
    for (let index = 0; index < samples; index += 1) {
      const sample = String(index).padStart(2, "0");
      const id = sessionId(sample);
      const key = sessionKey(sample);
      const scope = { agentId: "main", env, sessionId: id, sessionKey: key, storePath };
      entry.replaceSessionEntrySync(scope, { sessionId: id, updatedAt: Date.UTC(2026, 10, 1, 13) });
      const resolved = scopeApi.resolveSqliteTranscriptScope(scope);
      const events = sessionEvents(sample, turns, payloadBytes);
      transaction.runSqliteImmediateTransactionSync(database.db, () =>
        writer.appendTranscriptEventsInTransaction(database, resolved, events),
      );
      const stored = database.db
        .prepare(
          "SELECT count(*) AS rows, sum(event_utf8_bytes) AS raw_bytes, max(event_utf8_bytes) AS max_raw_bytes FROM transcript_events WHERE session_id = ? AND message_role = 'assistant' AND event_zstd IS NOT NULL",
        )
        .get(id);
      if (
        Number(stored?.rows) !== turns ||
        typeof stored?.raw_bytes !== "number" ||
        typeof stored?.max_raw_bytes !== "number"
      ) {
        throw new Error("Transcript writer did not store the expected compressed rows");
      }
      if (stored.max_raw_bytes > 4 * MiB) {
        throw new Error("A serialized transcript event exceeds the 4 MiB reader bound");
      }
      const eventBytes = stored.raw_bytes / turns;
      if (index === 0) {
        assistantRawBytesPerEvent = eventBytes;
      } else if (eventBytes !== assistantRawBytesPerEvent) {
        throw new Error("Row sizes differ");
      }
    }
    const prepared = usageWorker.prepareUsageCostWorker({
      config: config(),
      env,
      agentId: "main",
      databasePath: storePath,
      storePath,
    });
    const refreshed = await usageWorker.runUsageCostWorker(prepared, { kind: "refresh" }, true);
    if (refreshed.kind !== "refresh") {
      throw new Error("Usage cache seed did not complete");
    }
  } finally {
    await agentDbLifecycle.closeOpenClawAgentDatabaseByPathAsync(storePath);
  }
  process.stdout.write(
    header +
      JSON.stringify({
        kind: "seed",
        workspace,
        turns,
        samples,
        payloadBytes,
        assistantRawBytesPerEvent,
        storePath,
      }) +
      "\n",
  );
}

async function usageCall(root, sample) {
  const cfg = config();
  const [{ usageHandlers }, { createSessionRowProjection }, { bindSessionRowProjection }] =
    await Promise.all([
      importDist(root, "gateway/server-methods/usage", ["usageHandlers"]),
      importDist(root, "gateway/session-row-projection", ["createSessionRowProjection"]),
      importDist(root, "gateway/session-row-projection-access", ["bindSessionRowProjection"]),
    ]);
  const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
  const context = bindSessionRowProjection({ getRuntimeConfig: () => cfg }, () => projection);
  let response;
  try {
    await usageHandlers["sessions.usage"]({
      req: { type: "req", id: "tmf", method: "sessions.usage" },
      params: {
        startDate: "2026-11-01",
        endDate: "2026-11-02",
        key: sessionKey(sample),
        agentId: "main",
        limit: 10,
      },
      respond: (ok, payload, error) => {
        response = { ok, payload, error };
      },
      client: null,
      context,
      isWebchatConnect: () => false,
    });
  } finally {
    await projection.dispose();
  }
  if (!response?.ok || !Array.isArray(response.payload?.sessions)) {
    throw new Error("sessions.usage failed: " + JSON.stringify(response?.error));
  }
  const p95Ms = response.payload.aggregates?.latency?.p95Ms;
  if (typeof p95Ms !== "number") {
    throw new Error("sessions.usage did not return latency p95");
  }
  return { sessions: response.payload.sessions.length, latencyP95Ms: p95Ms };
}

async function anchorCall(root, sample, turns) {
  const [{ readSessionTranscriptAnchorsAsync }, agentDbPaths] = await Promise.all([
    importDist(root, "config/sessions/session-transcript-anchor-read", [
      "readSessionTranscriptAnchorsAsync",
    ]),
    importDist(root, "state/openclaw-agent-db.paths", ["resolveOpenClawAgentSqlitePath"]),
  ]);
  const env = process.env;
  const storePath = agentDbPaths.resolveOpenClawAgentSqlitePath({ agentId: "main", env });
  const result = await readSessionTranscriptAnchorsAsync(
    {
      agentId: "main",
      env,
      sessionId: sessionId(sample),
      sessionKey: sessionKey(sample),
      storePath,
    },
    { entryIds: [], afterSeq: 0 },
  );
  if (result.tail?.entries.length !== turns * 2) {
    throw new Error("Anchor tail returned an unexpected row count");
  }
  return { tailEntries: result.tail.entries.length, lastSeq: result.tail.lastSeq };
}

async function measure(options) {
  scratchPaths(options.workspace);
  const root = path.resolve(options.root);
  const kind = options.kind;
  const sample = options.sample;
  const turns = Number(options.turns ?? 100);
  if (kind !== "usage" && kind !== "anchor") {
    throw new Error("kind must be usage or anchor");
  }
  const warmupSample = sample === "00" ? "01" : "00";
  if (kind === "usage") {
    await usageCall(root, warmupSample);
  } else {
    await anchorCall(root, warmupSample, turns);
  }
  const cpuStart = process.cpuUsage();
  const started = performance.now();
  const result =
    kind === "usage" ? await usageCall(root, sample) : await anchorCall(root, sample, turns);
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStart);
  process.stdout.write(
    header +
      JSON.stringify({
        kind,
        sample,
        elapsedMs,
        cpuMs: (cpu.user + cpu.system) / 1_000,
        processMaxRssMiB: process.resourceUsage().maxRSS / 1024,
        result,
      }) +
      "\n",
  );
}

function childEnv(workspace) {
  const env = { ...process.env };
  for (const name of [
    "OPENCLAW_PROFILE",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_GATEWAY_PORT",
  ]) {
    delete env[name];
  }
  env.HOME = path.join(workspace, "home");
  env.OPENCLAW_STATE_DIR = path.join(workspace, "state");
  env.OPENCLAW_CONFIG_PATH = path.join(workspace, "config", "openclaw.json");
  env.OPENCLAW_GATEWAY_PORT = "19676";
  return env;
}

function runChild(mode, options, workspace) {
  const args = [script, mode];
  for (const [key, value] of Object.entries({ ...options, workspace })) {
    if (value !== undefined) {
      args.push("--" + key + "=" + String(value));
    }
  }
  const result = spawnSync(process.execPath, args, {
    cwd: options.root ?? process.cwd(),
    env: childEnv(workspace),
    encoding: "utf8",
    maxBuffer: 8 * MiB,
  });
  const line = (result.stdout ?? "").split(/\r?\n/u).findLast((item) => item.startsWith(header));
  let value;
  try {
    value = line ? JSON.parse(line.slice(header.length)) : undefined;
  } catch {}
  return {
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stderr: result.stderr,
    value,
  };
}

function median(values) {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
}

function summarize(rows) {
  const ok = rows.filter((row) => row.status === 0 && row.value);
  const latencies = ok.map((row) => row.value.elapsedMs);
  const cpu = ok.map((row) => row.value.cpuMs);
  return {
    outcome: ok.length === rows.length ? "ok" : "partial-or-failed",
    successfulSamples: ok.length,
    latencyMedianMs: latencies.length ? median(latencies) : null,
    latencyP95Ms: latencies.length
      ? latencies.toSorted((a, b) => a - b)[Math.ceil(latencies.length * 0.95) - 1]
      : null,
    cpuMedianMs: cpu.length ? median(cpu) : null,
    cpuP95Ms: cpu.length ? cpu.toSorted((a, b) => a - b)[Math.ceil(cpu.length * 0.95) - 1] : null,
    processMaxRssMiB: ok.length ? Math.max(...ok.map((row) => row.value.processMaxRssMiB)) : null,
    failures: rows
      .filter((row) => row.status !== 0)
      .map((row) => ({ status: row.status, signal: row.signal })),
  };
}

async function run(options) {
  const baseRoot = path.resolve(options["base-root"]);
  const fixRoot = path.resolve(options["fix-root"]);
  const samples = Number(options.samples ?? 5);
  const turns = Number(options.turns ?? 100);
  const payloadBytes = Number(options["payload-bytes"] ?? 3.5 * MiB);
  if (samples < 5) {
    throw new Error("At least five samples per variant are required");
  }
  if (payloadBytes < MiB || payloadBytes > 3.5 * MiB) {
    throw new Error("Event payloads must be 1–3.5 MiB");
  }
  const scratch = fs.mkdtempSync("/tmp/transcript-multi-field-e2e-");
  const seedHome = path.join(scratch, "seed");
  const baseHome = path.join(scratch, "base");
  const fixHome = path.join(scratch, "fix");
  const seeded = runChild(
    "seed",
    { root: fixRoot, samples, turns, "payload-bytes": payloadBytes },
    seedHome,
  );
  if (seeded.status !== 0 || !seeded.value) {
    throw new Error("Seed failed: " + (seeded.stderr ?? seeded.error ?? seeded.status));
  }
  for (const destination of [baseHome, fixHome]) {
    fs.mkdirSync(destination, { recursive: true });
    fs.cpSync(path.join(seedHome, "state"), path.join(destination, "state"), { recursive: true });
    fs.cpSync(path.join(seedHome, "config"), path.join(destination, "config"), { recursive: true });
  }
  const rows = [];
  for (const kind of ["usage", "anchor"]) {
    for (const sampleIndex of Array.from({ length: samples }, (_, index) => index)) {
      const sample = String(sampleIndex).padStart(2, "0");
      for (const variant of ["base", "fix"]) {
        const root = variant === "base" ? baseRoot : fixRoot;
        const workspace = variant === "base" ? baseHome : fixHome;
        rows.push({
          kind,
          sample,
          variant,
          ...runChild("measure", { root, kind, sample, turns }, workspace),
        });
      }
    }
  }
  const assistantRawBytesPerEvent = seeded.value.assistantRawBytesPerEvent;
  const table = [];
  for (const kind of ["usage", "anchor"]) {
    for (const variant of ["base", "fix"]) {
      const selected = rows.filter((row) => row.kind === kind && row.variant === variant);
      const readsPerRow = variant === "base" ? 3 : 1;
      const statements = kind === "usage" ? 2 : 1;
      const assistantFieldUdfCallsByWorkCount = turns * readsPerRow * statements;
      table.push({
        kind,
        variant,
        ...summarize(selected),
        assistantFieldUdfCallsByWorkCount,
        assistantPayloadReadMiB:
          (assistantRawBytesPerEvent * assistantFieldUdfCallsByWorkCount) / MiB,
      });
    }
  }
  process.stdout.write(
    JSON.stringify(
      {
        provider: "Crabbox AWS",
        node: process.versions.node,
        scratch,
        turnsPerSession: turns,
        payloadBytesPerAssistant: payloadBytes,
        assistantRawBytesPerEvent,
        samplesPerCell: samples,
        workerOldGenerationLimitMiB: 512,
        note: "Each timed production entry call is preceded by an untimed call on a different seeded session; module indexing/imports and first-use worker setup are excluded. Assistant payload-byte estimates model grouped/scalar reads only on compressed assistant rows (the fixture's session header is identity); the regression work-count tests separately include the compressed inherited-question case. Process RSS is process-wide, not worker-heap telemetry.",
        table,
      },
      null,
      2,
    ) + "\n",
  );
}

try {
  if (Number(process.versions.node.split(".")[0]) !== 24) {
    throw new Error("This E2E harness requires Node 24");
  }
  const [mode, ...args] = process.argv.slice(2);
  const options = parseFlags(args);
  if (mode === "seed") {
    await seed(options);
  } else if (mode === "measure") {
    await measure(options);
  } else if (mode === "run") {
    await run(options);
  } else {
    throw new Error("Expected mode seed, measure, or run");
  }
} catch (error) {
  process.stderr.write(String(error?.stack ?? error) + "\n");
  process.exitCode = 1;
}
