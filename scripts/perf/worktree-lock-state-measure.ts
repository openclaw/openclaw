/**
 * node --import ./scripts/tsx.mjs scripts/perf/worktree-lock-state-measure.ts \
 *   --base <exact-parent> --output <new-directory> --leases 800
 * Run at 100, 800 and 2,000 unrelated leases. Each run exercises the real Gateway
 * WebSocket remove RPC against one repository, native Git registrations and
 * SQLite leases. Five counterbalanced A1/A2/B triplets after warmup.
 * A1/A2 use the same parent code. A foreign lock makes the RPC repeatable.
 * Timings include a localhost client in the same process. Lookup timings isolate
 * the synchronous match after Git's list completes. Counts run separately.
 * Only git-lock.ts differs between arms. No Team state, model or external service.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import { devNull, loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import type { ManagedWorktreeRecord } from "../../src/agents/worktrees/types.js";
import { getFreePort } from "../lib/gateway-bench-probes.js";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  createGatewayBenchEnv,
  parsePositiveInt,
  summarizeNumbers,
} from "../lib/gateway-bench-runtime.js";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    output: { type: "string" },
    leases: { type: "string" },
    files: { type: "string" },
    sessions: { type: "string" },
    "transcript-mib": { type: "string" },
  },
});
assert(values.base && values.output, "Supply --base and a fresh --output");
const leases = parsePositiveInt(values.leases, 800, "leases");
const files = parsePositiveInt(values.files, 62_000, "files");
const sessions = parsePositiveInt(values.sessions, 5_000, "sessions");
const transcriptMiB = parsePositiveInt(values["transcript-mib"], 64, "transcript-mib");
const output = path.resolve(values.output);
await fs.mkdir(output);
const root = await fs.realpath(await fs.mkdtemp(path.join(output, "fixture-")));
const repo = path.join(root, "repo");
const peerRoot = path.join(root, "peer-worktrees");
const stateDir = path.join(root, "state");
const configPath = path.join(root, "openclaw.json");
const token = "synthetic-worktree-lock-measure";
const port = await getFreePort();
process.env = createGatewayBenchEnv(path.join(root, "home"), configPath, {
  startupTrace: false,
  caseEnv: {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    OPENCLAW_STATE_DIR: stateDir,
    TMPDIR: path.join(root, "tmp"),
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_PROVIDERS: "1",
  },
});
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const ownerFile = "src/agents/worktrees/git-lock.ts";
const ownerUrl = new URL(`../../${ownerFile}`, import.meta.url);
const base = execFileSync("git", ["rev-parse", `${values.base}^{commit}`], {
  encoding: "utf8",
}).trim();
const parent = execFileSync("git", ["show", `${base}:${ownerFile}`], { encoding: "utf8" });
const candidate = await fs.readFile(ownerUrl, "utf8");
const signature =
  "export async function lockState(record: ManagedWorktreeRecord): Promise<LockState> {";
const list = "(await listGitWorktrees(record.repoRoot)).find(";
function lookup(source: string) {
  assert(source.includes(signature) && source.includes(list));
  return source.split(signature)[1]!.split("\n}")[0]!.replace(list, "entries.find(");
}
type Measurement = ReturnType<ReturnType<typeof startMeasurement>>;
const arms = ["A1", "A2", "B"] as const;
type Arm = (typeof arms)[number];
type Sample = {
  arm: Arm;
  sample: number;
  load: number[];
  rpc: Measurement;
  match: Measurement;
  owner: Measurement;
};

function startMeasurement() {
  const allocation = getHeapStatistics().total_allocated_bytes;
  const cpu = process.threadCpuUsage();
  const start = performance.now();
  return () => {
    const wallMs = performance.now() - start;
    const used = process.threadCpuUsage(cpu);
    return {
      wallMs,
      mainCpuMs: (used.user + used.system) / 1000,
      allocatedBytes: getHeapStatistics().total_allocated_bytes - allocation,
    };
  };
}
const readings: Measurement[] = [];
let arm: Arm = "A1";
const probe = {
  arm: () => arm,
  measure: () => {
    const finish = startMeasurement();
    return () => readings.push(finish());
  },
};
const probeKey = "openclaw.perf.worktree-lock-state";
Object.defineProperty(globalThis, Symbol.for(probeKey), { value: probe, configurable: true });
const hook = registerHooks({
  load(url, context, next) {
    if (url !== ownerUrl.href) {
      return next(url, context);
    }
    const helpers = [parent, candidate]
      .map(
        (source, index) =>
          `function match${index}(record: ManagedWorktreeRecord, entries: Awaited<ReturnType<typeof listGitWorktrees>>) {${lookup(source)}\n}`,
      )
      .join("\n");
    const body = `
${signature}
  const probe = globalThis[Symbol.for(${JSON.stringify(probeKey)})];
  const finishOwner = probe.measure();
  const entries = await listGitWorktrees(record.repoRoot);
  const finishMatch = probe.measure();
  const state = (probe.arm() === "B" ? match1 : match0)(record, entries);
  finishMatch();
  finishOwner();
  return state;
}`;
    return {
      format: "module-typescript",
      shortCircuit: true,
      source: candidate.replace(
        `${signature}${candidate.split(signature)[1]!.split("\n}")[0]}\n}`,
        `${helpers}\n${body}`,
      ),
    };
  },
});

try {
  await Promise.all(
    [repo, peerRoot, path.join(root, "tmp"), path.join(root, "home")].map((dir) => fs.mkdir(dir)),
  );
  git("init", "-b", "main");
  await fs.writeFile(path.join(repo, "README.md"), "synthetic worktree\n");
  git("add", "README.md");
  git(
    "-c",
    "user.name=Synthetic",
    "-c",
    "user.email=bench@example.invalid",
    "commit",
    "-m",
    "Fixture",
  );
  const head = git("rev-parse", "HEAD");
  const remote = path.join(root, "remote.git");
  git("init", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  const { seedTeamShapeSessions } = await import("./team-shape-sessions.js");
  const { logicalTranscriptBytes } = await seedTeamShapeSessions({
    stateDir,
    sessions,
    seed: 2824,
    now: Date.now(),
    retainedRuns: 0,
    transcriptBytes: transcriptMiB * 1024 ** 2,
  });
  const { resolveOpenClawAgentSqlitePath } =
    await import("../../src/state/openclaw-agent-db.paths.js");
  const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
  const { closeOpenClawStateDatabaseAsync, runOpenClawStateWriteTransaction } =
    await import("../../src/state/openclaw-state-db.js");
  const { insertRegistryWorktreeInDatabase } =
    await import("../../src/agents/worktrees/registry-run-end.worker.js");
  const { admitWorktreeRunLeaseInDatabase } =
    await import("../../src/agents/worktrees/run-lease-store.kernel.js");
  const { listGitWorktrees } = await import("../../src/agents/worktrees/git.js");
  const { resolveRegisteredRepository } =
    await import("../../src/agents/worktrees/repository-paths.js");
  const { fingerprint } = await resolveRegisteredRepository(repo);
  const peers: ManagedWorktreeRecord[] = [];
  const adminRoot = path.join(repo, ".git", "worktrees");
  await fs.mkdir(adminRoot);
  for (let index = 0; index < leases; index++) {
    const id = `peer-${index.toString().padStart(5, "0")}`;
    const checkout = path.join(peerRoot, id);
    const admin = path.join(adminRoot, id);
    await fs.mkdir(admin);
    await fs.mkdir(checkout);
    await Promise.all([
      fs.writeFile(path.join(admin, "HEAD"), `${head}\n`),
      fs.writeFile(path.join(admin, "gitdir"), `${path.join(checkout, ".git")}\n`),
      fs.writeFile(path.join(admin, "commondir"), "../..\n"),
      fs.writeFile(path.join(admin, "locked"), `openclaw pid=${process.pid}\n`),
      fs.writeFile(path.join(checkout, ".git"), `gitdir: ${admin}\n`),
    ]);
    peers.push({
      id,
      name: id,
      path: checkout,
      repoRoot: repo,
      repoFingerprint: fingerprint,
      branch: id,
      ownerKind: "manual",
      baseRef: "HEAD",
      createdAt: 1,
      lastActiveAt: 1,
    });
  }
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      for (const record of peers) {
        insertRegistryWorktreeInDatabase(db, { record });
        admitWorktreeRunLeaseInDatabase(db, {
          worktreeId: record.id,
          token: record.id,
          pid: process.pid,
          startTime: null,
          now: 1,
        });
      }
    },
    { env: process.env },
  );
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const agentDbBytes = (
    await fs.stat(resolveOpenClawAgentSqlitePath({ agentId: "main", env: process.env }))
  ).size;
  const bytesPerFile = 18_432;
  const payload = Buffer.alloc(bytesPerFile, "w");
  const bulk = path.join(repo, ".synthetic-workspace");
  await fs.mkdir(bulk);
  await fs.appendFile(path.join(repo, ".git", "info", "exclude"), "\n.synthetic-workspace/\n");
  for (let offset = 0; offset < files; offset += 64) {
    await Promise.all(
      Array.from({ length: Math.min(64, files - offset) }, (_, index) =>
        fs.writeFile(path.join(bulk, `file-${offset + index}`), payload),
      ),
    );
  }
  await fs.writeFile(
    configPath,
    JSON.stringify({
      ...BASE_GATEWAY_BENCH_CONFIG,
      agents: { defaults: { workspace: repo, skipBootstrap: true } },
      gateway: { ...BASE_GATEWAY_BENCH_CONFIG.gateway, auth: { mode: "token", token } },
      plugins: { enabled: false },
      cron: { enabled: false },
      logging: { consoleLevel: "error", file: path.join(output, "gateway.log") },
      worktreeAcceleration: false,
    }),
  );
  const { startGatewayServer } = await import("../../src/gateway/server.js");
  const { GatewayClient } = await import("../../src/gateway/client.js");
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  const connected = Promise.withResolvers<void>();
  const client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    scopes: ["operator.admin"],
    onHelloOk: () => connected.resolve(),
    onConnectError: (error) => connected.reject(error),
    requestTimeoutMs: 60_000,
  });
  try {
    await server.startupSettled;
    client.start();
    await connected.promise;
    const target = await client.request<{ id: string; path: string }>("worktrees.create", {
      repoRoot: repo,
      baseRef: "HEAD",
      name: "zz-measure-target",
    });
    git("worktree", "lock", "--reason", "synthetic retention", target.path);
    const entries = await listGitWorktrees(repo);
    assert.equal(entries.length, leases + 2);
    const targetIndex = entries.findIndex((entry) => entry.path === target.path);
    assert(targetIndex > 0);
    const remove = () =>
      assert.rejects(
        client.request("worktrees.remove", { id: target.id }),
        /worktree has a foreign lock: synthetic retention/,
      );
    for (let warm = 0; warm < 3; warm++) {
      for (const label of ["A1", "B"] as const) {
        arm = label;
        await remove();
      }
    }
    const resolutions: Record<string, number> = {};
    const resolve = path.resolve;
    for (const label of ["A1", "B"] as const) {
      arm = label;
      let count = 0;
      path.resolve = (...parts) => {
        if (
          parts.length === 1 &&
          (parts[0] === target.path || parts[0]?.startsWith(peerRoot + path.sep))
        ) {
          count++;
        }
        return resolve(...parts);
      };
      try {
        await remove();
      } finally {
        path.resolve = resolve;
      }
      resolutions[label] = count;
    }
    readings.length = 0;
    const results: Sample[] = [];
    for (let sample = 0; sample < 5; sample++) {
      for (const label of sample % 2 ? arms.toReversed() : arms) {
        arm = label;
        const load = loadavg();
        const finish = startMeasurement();
        await remove();
        const rpc = finish();
        assert.equal(readings.length, 2);
        results.push({ arm, sample, load, rpc, match: readings[0]!, owner: readings[1]! });
        readings.length = 0;
      }
    }
    assert.equal(
      (await listGitWorktrees(repo)).find((entry) => entry.path === target.path)?.lockedReason,
      "synthetic retention",
    );
    git("worktree", "unlock", target.path);
    const unlocked = await client.request<{ removed: boolean }>("worktrees.remove", {
      id: target.id,
    });
    assert.equal(unlocked.removed, true);
    const summary = Object.fromEntries(
      arms.map((label) => [
        label,
        Object.fromEntries(
          (["rpc", "match", "owner"] as const).map((scope) => [
            scope,
            Object.fromEntries(
              (["wallMs", "mainCpuMs", "allocatedBytes"] as const).map((metric) => [
                metric,
                summarizeNumbers(
                  results.filter((r) => r.arm === label).map((r) => r[scope][metric]),
                ),
              ]),
            ),
          ]),
        ),
      ]),
    );
    await fs.writeFile(
      path.join(output, "report.json"),
      JSON.stringify(
        {
          base,
          node: process.version,
          leases,
          targetIndex,
          resolutions,
          files,
          workspaceBytes: files * bytesPerFile,
          sessions,
          agentDbBytes,
          logicalTranscriptBytes,
          summary,
          results,
        },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ leases, targetIndex, resolutions, summary }, null, 2));
  } finally {
    await client.stopAndWait();
    await server.close();
  }
} finally {
  hook.deregister();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for(probeKey)];
  await fs.rm(root, { recursive: true, force: true });
}
