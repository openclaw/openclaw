// Base-vs-head proof workload for async skill command path resolution
// (PR #231174, issue #231047).
//
// Runs isolated Gateways from two checkouts over the real WebSocket RPC
// transport with an identical fixture: 240 workspace skills (half behind
// 8-hop symlink chains) plus a CaseSkill dir, a persisted session carrying
// an auth-profile override (so `chat.startup` reaches `prepareAgent` in
// chat-metadata-runtime), and a controlled filesystem churn load.
//
// A counting hook is injected into `src/agents/utils/paths.ts` in both
// checkouts for the duration of the run (and reverted afterwards) to count
// synchronous vs asynchronous SKILL.md canonicalize lookups per phase.
//
// Usage:
//   node --import ./scripts/tsx.mjs scripts/bench-skill-command-paths.mts \
//     --base <base-checkout> [--head <head-checkout>] [--runs 5] \
//     [--skills 240] [--out results.json]
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    head: { type: "string", default: process.cwd() },
    runs: { type: "string", default: "5" },
    skills: { type: "string", default: "240" },
    out: { type: "string", default: "skill-command-paths-results.json" },
  },
});
if (!values.base) {
  throw new Error("--base <base-checkout> is required");
}
const HEAD = path.resolve(values.head!);
const BASE = path.resolve(values.base);
const RUNS = Number(values.runs);
const N_SKILLS = Number(values.skills);
const OUT = path.resolve(values.out!);

const { connectGatewayClient, disconnectGatewayClient } = await import(
  path.join(HEAD, "src/gateway/test-helpers.e2e.ts")
);

const HOOK = `
// PROOF-ONLY counting hook injected by bench-skill-command-paths.mts.
const proofAgg = () => ({ count: 0, byCaller: {} as Record<string, number>, samples: [] as [string, string][] });
const proofState = ((globalThis as any).__proof ??= { sync: proofAgg(), async: proofAgg() });
function proofCaller(): string {
  const lines = (new Error().stack ?? "").split("\\n").slice(2, 12);
  for (const line of lines) {
    const m = line.match(/at (?:async )?([\\w$.<>]+) \\(/);
    if (m && !/canonicalizePath|proofRecord|proofCaller/.test(m[1])) return m[1];
  }
  return "unknown";
}
function proofRecord(kind: "sync" | "async", input: string, output: string, caller = proofCaller()) {
  if (!input.endsWith("SKILL.md")) return;
  const agg = proofState[kind];
  agg.count++;
  agg.byCaller[caller] = (agg.byCaller[caller] ?? 0) + 1;
  if (agg.samples.length < 8 && (input.includes("CaseSkill") || input.includes("link-") || agg.samples.length < 2))
    agg.samples.push([input, output]);
}
`;

function applyHook(repo: string): () => void {
  const file = path.join(repo, "src/agents/utils/paths.ts");
  const original = fs.readFileSync(file, "utf8");
  let patched = original.replace(
    "export function canonicalizePath(path: string): string {\n  try {\n    return realpathSync(path);\n  } catch {\n    return path;\n  }\n}",
    'export function canonicalizePath(path: string): string {\n  try {\n    const resolved = realpathSync(path);\n    proofRecord("sync", path, resolved);\n    return resolved;\n  } catch {\n    proofRecord("sync", path, path);\n    return path;\n  }\n}',
  );
  patched = patched.replace(
    "    return await realpathAsync(path);\n  } catch {\n    return path;\n  }",
    '    const resolved = await realpathAsync(path);\n    proofRecord("async", path, resolved);\n    return resolved;\n  } catch {\n    proofRecord("async", path, path);\n    return path;\n  }',
  );
  if (patched === original || !patched.includes('proofRecord("sync"')) {
    throw new Error(`counting hook did not apply in ${repo}`);
  }
  const anchor = patched.indexOf("export function canonicalizePath");
  patched = patched.slice(0, anchor) + HOOK + "\n" + patched.slice(anchor);
  fs.writeFileSync(file, patched);
  return () => fs.writeFileSync(file, original);
}

const HOST_SOURCE = `
import path from "node:path";
const repo = process.env.PROOF_REPO;
const port = Number(process.env.PROOF_PORT);
const token = process.env.PROOF_TOKEN;
const fresh = () => ({ count: 0, byCaller: {}, samples: [] });
let drifts = [];
let expected = Date.now() + 5;
setInterval(() => {
  const now = Date.now();
  drifts.push(Math.max(0, now - expected));
  expected = now + 5;
}, 5).unref();
process.on("message", (msg) => {
  const proof = (globalThis.__proof ??= { sync: fresh(), async: fresh() });
  if (msg.type === "reset") {
    proof.sync = fresh(); proof.async = fresh();
    drifts = []; expected = Date.now() + 5;
    process.send?.({ type: "reset-ack" });
  } else if (msg.type === "read") {
    process.send?.({ type: "read-result",
      sync: JSON.parse(JSON.stringify(proof.sync)),
      async: JSON.parse(JSON.stringify(proof.async)), drifts });
  }
});
const bootT0 = Date.now();
const { startGatewayServer } = await import(path.join(repo, "src/gateway/server.ts"));
const server = await startGatewayServer(port, {
  bind: "loopback", auth: { mode: "token", token }, controlUiEnabled: false,
});
await server.startupSettled;
process.send?.({ type: "ready", port, bootMs: Date.now() - bootT0 });
process.on("SIGTERM", async () => {
  try { await server.close({ reason: "proof done" }); } catch {}
  process.exit(0);
});
`;

const SEED_SOURCE = `
import path from "node:path";
const repo = process.env.PROOF_REPO;
const { captureRuntimeConfigAsyncReader } = await import(path.join(repo, "src/config/config.ts"));
await captureRuntimeConfigAsyncReader()();
const { upsertSessionEntryCore } = await import(path.join(repo, "src/config/sessions/session-accessor.ts"));
await upsertSessionEntryCore(
  { agentId: "main", sessionKey: "agent:main:main", sessionId: "proof-session" },
  { sessionId: "proof-session", updatedAt: Date.now(),
    authProfileOverride: "test:locked", authProfileOverrideSource: "user" },
);
console.log("seeded");
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const liveChildren = new Set<ChildProcess>();
const liveFixtures = new Set<string>();
const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: proof skill ${name}\n---\nFollow the proof.\n`;

function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-proof-"));
  const workspace = path.join(home, "openclaw");
  const skillsDir = path.join(workspace, "skills");
  fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(skillsDir, { recursive: true });
  for (let i = 0; i < N_SKILLS; i++) {
    const id = String(i).padStart(4, "0");
    if (i % 2 === 0) {
      const dir = path.join(skillsDir, `skill-${id}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "SKILL.md"), skillMd(`skill-${id}`));
    } else {
      const real = path.join(skillsDir, ".store", `real-${id}`);
      fs.mkdirSync(real, { recursive: true });
      fs.writeFileSync(path.join(real, "SKILL.md"), skillMd(`skill-${id}`));
      let target = real;
      for (let hop = 7; hop >= 0; hop--) {
        const link = path.join(skillsDir, ".chains", `c${id}`, String(hop));
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(target, link);
        target = link;
      }
      fs.symlinkSync(target, path.join(skillsDir, `link-${id}`));
    }
  }
  const caseDir = path.join(skillsDir, "CaseSkill");
  fs.mkdirSync(caseDir);
  fs.writeFileSync(path.join(caseDir, "SKILL.md"), skillMd("case-skill"));
  const token = "proof-" + crypto.randomBytes(8).toString("hex");
  const cfg = {
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        model: "test/model",
        models: { "test/model": {} },
      },
      entries: { main: { workspace } },
    },
    gateway: { auth: { mode: "token", token } },
    auth: { profiles: { "test:locked": { provider: "test", mode: "api_key" } } },
    models: {
      providers: {
        test: {
          baseUrl: "http://127.0.0.1:9",
          apiKey: "proof",
          api: "openai-completions",
          models: [{ id: "model", name: "model" }],
        },
      },
    },
  };
  const configPath = path.join(home, ".openclaw", "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  return { home, workspace, skillsDir, configPath, token };
}

function startChurn(home: string): ChildProcess[] {
  const code = `
    const fs=require("node:fs"),path=require("node:path");
    const root=${JSON.stringify(path.join(home, "openclaw", "skills"))};
    const names=fs.readdirSync(root); let i=0;
    (function loop(){ for(let k=0;k<100;k++){ const n=names[(i++)%names.length];
      try{ fs.realpathSync(path.join(root,n,"SKILL.md")); fs.statSync(path.join(root,n)); }catch{} }
      setTimeout(loop,5); })();`;
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  return [child];
}

type Phase = {
  rpcMs: number;
  driftMax: number;
  driftP95: number;
  syncSkill: number;
  asyncSkill: number;
  syncByCaller: Record<string, number>;
  asyncByCaller: Record<string, number>;
  syncSamples: [string, string][];
  asyncSamples: [string, string][];
};
type LookupAgg = {
  count: number;
  byCaller: Record<string, number>;
  samples: [string, string][];
};
type IpcMessage = { type: string; sync?: LookupAgg; async?: LookupAgg; drifts?: number[] };
type CommandEntry = { source?: string; name: string };
type RunResult = Awaited<ReturnType<typeof runOnce>>;
const p95 = (xs: number[]): number =>
  xs.length
    ? ([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(0.95 * xs.length) - 1)] ?? 0)
    : 0;

async function runOnce(
  rev: "base" | "head",
  port: number,
  workDir: string,
  repos: Record<"base" | "head", string>,
) {
  const repo = repos[rev];
  const fx = makeFixture();
  liveFixtures.add(fx.home);
  const loadBefore = os.loadavg();
  // Secretless, fixture-only environment: never inherit ambient credentials
  // or skill-root overrides into the measured checkout code.
  const env = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    NODE_ENV: "test",
    HOME: fx.home,
    OPENCLAW_STATE_DIR: path.join(fx.home, ".openclaw"),
    OPENCLAW_CONFIG_PATH: fx.configPath,
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_PROVIDERS: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(fx.home, "empty-plugins"),
    PROOF_REPO: repo,
    PROOF_PORT: String(port),
    PROOF_TOKEN: fx.token,
  };
  fs.mkdirSync(env.OPENCLAW_BUNDLED_PLUGINS_DIR, { recursive: true });
  const seed = spawnSync(
    process.execPath,
    ["--import", path.join(repo, "scripts/tsx.mjs"), path.join(workDir, "seed-session.mts")],
    { cwd: repo, env, encoding: "utf8", timeout: 300_000 },
  );
  if (seed.status !== 0) {
    fs.rmSync(fx.home, { recursive: true, force: true });
    liveFixtures.delete(fx.home);
    throw new Error(`seed failed: ${(seed.stdout + seed.stderr).slice(-1000)}`);
  }
  const host = spawn(
    process.execPath,
    ["--import", path.join(repo, "scripts/tsx.mjs"), path.join(workDir, "gateway-host.mts")],
    { cwd: repo, env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  liveChildren.add(host);
  host.once("exit", () => liveChildren.delete(host));
  let hostLog = "";
  host.stdout?.on("data", (d) => (hostLog += d));
  host.stderr?.on("data", (d) => (hostLog += d));
  const ipcWait = (type: string, timeoutMs = 420_000) =>
    new Promise<IpcMessage>((resolve, reject) => {
      const to = setTimeout(
        () => reject(new Error(`ipc ${type} timeout\n${hostLog.slice(-3000)}`)),
        timeoutMs,
      );
      const on = (m: IpcMessage) => {
        if (m?.type === type) {
          clearTimeout(to);
          host.off("message", on);
          resolve(m);
        }
      };
      host.on("message", on);
    });
  let churn: ChildProcess[] = [];
  let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  const phases: Record<string, Phase> = {};
  let startupCold: string[] = [];
  let startupRepeat: string[] = [];
  let startupMoved: string[] = [];
  let listCatalog: string[] = [];
  let moveAttempts = 0;
  try {
    await ipcWait("ready");
    churn = startChurn(fx.home);
    process.env.HOME = fx.home;
    process.env.OPENCLAW_STATE_DIR = path.join(fx.home, ".openclaw");
    client = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: fx.token,
      clientDisplayName: "bench-skill-command-paths",
      scopes: ["operator.admin"],
    });
    const phase = async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
      host.send({ type: "reset" });
      await ipcWait("reset-ack", 10_000);
      const t0 = performance.now();
      const result = await fn();
      const rpcMs = performance.now() - t0;
      await sleep(30);
      host.send({ type: "read" });
      const read = await ipcWait("read-result", 10_000);
      if (!read.sync || !read.async || !read.drifts) {
        throw new Error("incomplete proof read-result");
      }
      phases[name] = {
        rpcMs,
        driftMax: Math.max(0, ...read.drifts),
        driftP95: p95(read.drifts),
        syncSkill: read.sync.count,
        asyncSkill: read.async.count,
        syncByCaller: read.sync.byCaller,
        asyncByCaller: read.async.byCaller,
        syncSamples: read.sync.samples,
        asyncSamples: read.async.samples,
      };
      return result;
    };
    // The persisted auth-profile override makes chat.startup take the
    // session-catalog path into prepareAgent (unprepared agent catalog).
    const startupSkills = async (): Promise<string[]> => {
      const res = (await client!.request("chat.startup", {
        sessionKey: "agent:main:main",
      })) as { metadata?: { commands?: CommandEntry[] }; commands?: CommandEntry[] };
      const cmds = res.metadata?.commands ?? res.commands ?? [];
      return cmds
        .filter((c) => c.source === "skill")
        .map((c) => c.name)
        .sort();
    };
    startupCold = await phase("cold.chat.startup", startupSkills);
    startupRepeat = await phase("repeat.chat.startup", startupSkills);
    const from = path.join(fx.skillsDir, "skill-0000");
    const to = path.join(fx.skillsDir, "skill-0000-moved");
    fs.renameSync(from, to);
    fs.writeFileSync(path.join(to, "SKILL.md"), skillMd("skill-0000-moved"));
    for (moveAttempts = 1; moveAttempts <= 30; moveAttempts++) {
      startupMoved = await phase("move.chat.startup", startupSkills);
      if (startupMoved.includes("skill_0000_moved") && !startupMoved.includes("skill_0000")) {
        break;
      }
      await sleep(1000);
    }
    if (!startupMoved.includes("skill_0000_moved") || startupMoved.includes("skill_0000")) {
      throw new Error("skill move never became visible in chat.startup catalog");
    }
    listCatalog = await phase("move.commands.list", async () => {
      const res = (await client!.request("commands.list", { agentId: "main" })) as {
        commands: CommandEntry[];
      };
      return res.commands
        .filter((c) => c.source === "skill")
        .map((c) => c.name)
        .sort();
    });
  } finally {
    if (client) {
      await disconnectGatewayClient(client).catch(() => {});
    }
    churn.forEach((c) => c.kill("SIGKILL"));
    host.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => host.once("exit", r)),
      sleep(15_000).then(() => host.kill("SIGKILL")),
    ]);
    fs.rmSync(fx.home, { recursive: true, force: true });
    liveFixtures.delete(fx.home);
  }
  const redact = (s: string) => s.split(fx.home).join("$TMPHOME").split(repo).join("$REPO");
  for (const p of Object.values(phases)) {
    p.syncSamples = p.syncSamples.map(([a, b]) => [redact(a), redact(b)]);
    p.asyncSamples = p.asyncSamples.map(([a, b]) => [redact(a), redact(b)]);
  }
  const hash = (names: string[]) =>
    crypto.createHash("sha256").update(names.join("\n")).digest("hex").slice(0, 16);
  const result = {
    rev,
    loadBefore,
    loadAfter: os.loadavg(),
    phases,
    moveAttempts,
    catalog: {
      startupColdCount: startupCold.length,
      startupRepeatCount: startupRepeat.length,
      startupRepeatHash: hash(startupRepeat),
      startupMovedCount: startupMoved.length,
      startupMovedHash: hash(startupMoved),
      movedHasNew: startupMoved.includes("skill_0000_moved"),
      movedDroppedOld: !startupMoved.includes("skill_0000"),
      hasCaseSkill: startupRepeat.includes("case_skill"),
      listMatchesStartupMoved: JSON.stringify(listCatalog) === JSON.stringify(startupMoved),
      names: startupRepeat,
    },
  };
  return result;
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-bench-skill-paths-"));
fs.writeFileSync(path.join(workDir, "gateway-host.mts"), HOST_SOURCE);
fs.writeFileSync(path.join(workDir, "seed-session.mts"), SEED_SOURCE);
for (const repo of [BASE, HEAD]) {
  const dirty = spawnSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=no"], {
    encoding: "utf8",
  }).stdout.trim();
  if (dirty) {
    throw new Error(`checkout ${repo} has uncommitted tracked changes; commit or stash first`);
  }
}
// Instrument disposable worktrees so caller-owned checkouts are never edited.
const disposable: { source: string; dir: string }[] = [];
const makeDisposable = (source: string, name: string): string => {
  const dir = path.join(workDir, name);
  const added = spawnSync("git", ["-C", source, "worktree", "add", "--detach", dir, "HEAD"], {
    encoding: "utf8",
  });
  if (added.status !== 0) {
    throw new Error(`git worktree add failed for ${source}: ${added.stderr.slice(-500)}`);
  }
  disposable.push({ source, dir });
  const modules = path.join(source, "node_modules");
  if (fs.existsSync(modules)) {
    fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
  }
  return dir;
};
const removeDisposable = () => {
  for (const { source, dir } of disposable) {
    spawnSync("git", ["-C", source, "worktree", "remove", "--force", dir], { encoding: "utf8" });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  disposable.length = 0;
};
let repos: Record<"base" | "head", string>;
try {
  repos = { base: makeDisposable(BASE, "base"), head: makeDisposable(HEAD, "head") };
  applyHook(repos.base);
  applyHook(repos.head);
} catch (err) {
  removeDisposable();
  throw err;
}
const revertOnSignal = () => {
  for (const child of liveChildren) {
    child.kill("SIGKILL");
  }
  for (const home of liveFixtures) {
    fs.rmSync(home, { recursive: true, force: true });
  }
  removeDisposable();
  process.exit(130);
};
process.once("SIGINT", revertOnSignal);
process.once("SIGTERM", revertOnSignal);
try {
  const order: ("base" | "head")[] = [];
  for (let i = 0; i < RUNS; i++) {
    order.push(...(i % 2 === 0 ? (["base", "head"] as const) : (["head", "base"] as const)));
  }
  const revision = (repo: string) =>
    spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const workload = {
    base: BASE,
    head: HEAD,
    baseRevision: revision(BASE),
    headRevision: revision(HEAD),
    runs: RUNS,
    skills: N_SKILLS,
    order,
  };
  const results: RunResult[] = fs.existsSync(OUT)
    ? (() => {
        const prior = JSON.parse(fs.readFileSync(OUT, "utf8")) as {
          workload?: unknown;
          results: RunResult[];
        };
        if (JSON.stringify(prior.workload) !== JSON.stringify(workload)) {
          throw new Error(`--out ${OUT} holds results from a different workload; use a fresh file`);
        }
        return prior.results;
      })()
    : [];
  if (results.length) {
    console.log(`resuming with ${results.length} completed runs`);
  }
  let port = 19890 + results.length;
  for (const rev of order.slice(results.length)) {
    const t0 = Date.now();
    let r;
    try {
      r = await runOnce(rev, port++, workDir, repos);
    } catch (err) {
      console.log(`${rev} run failed (${String(err).slice(0, 200)}); retrying once`);
      r = await runOnce(rev, port++, workDir, repos);
    }
    results.push(r);
    fs.writeFileSync(OUT, JSON.stringify({ workload, order, results }, null, 2));
    console.log(
      `${rev} run done in ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
        `catalog=${r.catalog.startupRepeatCount} ` +
        `coldSync=${r.phases["cold.chat.startup"]?.syncSkill} coldAsync=${r.phases["cold.chat.startup"]?.asyncSkill} ` +
        `moveSync=${r.phases["move.chat.startup"]?.syncSkill} moveAsync=${r.phases["move.chat.startup"]?.asyncSkill} ` +
        `moveAttempts=${r.moveAttempts}`,
    );
  }
  console.log(`wrote ${OUT}`);
} finally {
  removeDisposable();
  fs.rmSync(workDir, { recursive: true, force: true });
}
