import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE,
  MARKED,
  ARMS,
  makeConfig,
  startGateway,
  stopProcess,
  readJson,
  writeJson,
  sha,
  termination,
} from "../knowledge-eval/common.mjs";

export { BASE, ARMS, MARKED, readJson, writeJson, sha, termination };
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ASSETS = path.join(HERE, "assets");
export const CONTEXTS = {
  warm59: { turns: 3, targetChars: 204000 },
  warm146: { turns: 7, targetChars: 515000 },
};
export function locations() {
  assert.equal(process.env.KNOWLEDGE_EVAL_REMOTE, "1", "Parent-provisioned remote execution only.");
  const root = process.env.WARM_EVAL_ROOT,
    repo = process.env.KNOWLEDGE_EVAL_REPO;
  assert(
    root && repo && path.isAbsolute(root) && path.isAbsolute(repo),
    "Set absolute WARM_EVAL_ROOT and KNOWLEDGE_EVAL_REPO.",
  );
  assert(
    process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR),
    "Preserve the parent's task-owned TMPDIR.",
  );
  const knowledgeRoot = process.env.KNOWLEDGE_EVAL_ROOT;
  assert(
    !knowledgeRoot || path.resolve(root) !== path.resolve(knowledgeRoot),
    "Warm and Knowledge state roots must differ.",
  );
  assert(
    path.resolve(root) !== path.resolve(HERE) &&
      !path.resolve(root).startsWith(path.resolve(HERE) + path.sep),
    "Keep runtime state outside runner source.",
  );
  const port = Number(process.env.WARM_EVAL_PORT || 23990),
    cdpPort = Number(process.env.WARM_EVAL_CDP_PORT || 24015);
  assert([port, cdpPort].every((n) => Number.isInteger(n) && n > 1024 && n < 65536));
  assert(
    new Set([port, port + 2, cdpPort, 28461]).size === 4 && port !== 18789,
    "Distinct non-default owned ports required.",
  );
  return {
    root,
    repo,
    port,
    cdpPort,
    state: path.join(root, "state"),
    workspace: path.join(root, "participant"),
    control: path.join(root, "controller"),
  };
}
export async function verifyAssets() {
  const manifest = await readJson(path.join(ASSETS, "inputs.json"));
  for (const row of manifest.files)
    assert.equal(
      sha(await fs.readFile(path.join(ASSETS, row.path))),
      row.sha256,
      "Recovered asset changed: " + row.path,
    );
  for (const row of manifest.sharedHelpers)
    assert.equal(
      sha(await fs.readFile(path.join(HERE, "../knowledge-eval", row.path))),
      row.sha256,
      "Shared helper changed; reconcile/freeze its contract: " + row.path,
    );
  return manifest;
}
export async function verifyBuild(loc, budget) {
  const file =
    process.env.WARM_EVAL_BUILD_MANIFEST ||
    path.join(loc.repo, ".openclaw/tmp/knowledge-eval-build.json");
  const manifest = await readJson(file);
  assert.equal(manifest.baseCommit, BASE);
  assert(ARMS.includes(manifest.budget));
  if (budget !== undefined)
    assert.equal(
      manifest.budget,
      budget,
      "Parent must activate the exact prebuilt arm; this runner never builds.",
    );
  const assetManifest = await verifyAssets();
  for (const row of assetManifest.currentMainManifests)
    assert.equal(
      sha(await fs.readFile(path.join(loc.repo, row.path))),
      row.sha256,
      "Do not change current-main metadata: " + row.path,
    );
  const owner = "src/agents/tool-surface-plan.ts";
  const entry = manifest.sourceFiles?.find((x) => x.path === owner);
  assert(
    entry && sha(await fs.readFile(path.join(loc.repo, owner))) === entry.sha256,
    "Build/source budget binding missing.",
  );
  return {
    manifestPath: file,
    manifestSha256: sha(await fs.readFile(file)),
    baseCommit: manifest.baseCommit,
    budget: manifest.budget,
    sourceSha256: manifest.sourceSha256,
    outputSha256: manifest.outputSha256,
  };
}
export async function configFor(loc, { model, writes, providerUrl, runName }) {
  const savedRoot = process.env.KNOWLEDGE_EVAL_ROOT,
    savedPort = process.env.KNOWLEDGE_EVAL_PORT;
  process.env.KNOWLEDGE_EVAL_ROOT = loc.root;
  process.env.KNOWLEDGE_EVAL_PORT = String(loc.port);
  let ctx;
  try {
    ctx = await makeConfig({ model, writes, providerUrl, runName });
  } finally {
    if (savedRoot === undefined) delete process.env.KNOWLEDGE_EVAL_ROOT;
    else process.env.KNOWLEDGE_EVAL_ROOT = savedRoot;
    if (savedPort === undefined) delete process.env.KNOWLEDGE_EVAL_PORT;
    else process.env.KNOWLEDGE_EVAL_PORT = savedPort;
  }
  const overlay = await readJson(path.join(ASSETS, "fixtures/gateway-overlay.json"));
  ctx.config.plugins.allow = ["openai", "knowledge", "browser", "github", "crabbox"];
  for (const name of ["browser", "github", "crabbox"])
    ctx.config.plugins.entries[name] = { enabled: true };
  ctx.config.tools.allow = [
    "knowledge_*",
    "browser",
    "github_read",
    "github_search",
    "crabbox",
    "tool_search",
    "tool_describe",
    "dispatch_action",
  ];
  ctx.config.tools.codeMode = false;
  ctx.config.browser = {
    enabled: true,
    headless: true,
    evaluateEnabled: false,
    attachOnly: true,
    defaultProfile: "warm",
    profiles: {
      warm: { driver: "openclaw", cdpUrl: "http://127.0.0.1:" + loc.cdpPort, attachOnly: true },
    },
    ssrfPolicy: { dangerouslyAllowPrivateNetwork: false, allowedHostnames: ["127.0.0.1"] },
  };
  ctx.config.cloudWorkers = structuredClone(overlay.cloudWorkers);
  for (const profile of Object.values(ctx.config.cloudWorkers.profiles))
    profile.settings.binary = path.join(loc.root, "never-create-a-crabbox");
  await assertAbsent(path.join(loc.root, "never-create-a-crabbox"));
  ctx.config.logging = { file: path.join(loc.root, "private-gateway.log"), consoleLevel: "info" };
  const home = path.join(loc.root, "home");
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  ctx.env = {
    ...ctx.env,
    HOME: home,
    OPENCLAW_HOME: home,
    OPENCLAW_GATEWAY_PORT: String(loc.port),
    NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1", "localhost", "::1"]
      .filter(Boolean)
      .join(","),
  };
  ctx.env.no_proxy = ctx.env.NO_PROXY;
  delete ctx.env.OPENCLAW_GATEWAY_URL;
  if (!providerUrl) delete ctx.env.OPENAI_API_KEY;
  await writeJson(ctx.configPath, ctx.config);
  const redacted = structuredClone(ctx.config);
  redacted.gateway.auth.token = "<isolated-gateway-token>";
  await writeJson(path.join(loc.control, runName + ".config.json"), redacted);
  return ctx;
}
export async function assertAbsent(file) {
  try {
    await fs.access(file);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Already exists; preserve/reconcile rather than replay: " + file);
}
export function owner(directory) {
  const children = [];
  let gateway, proxy, closed;
  async function spawnOwned(argv, env, name) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const log = await fs.open(path.join(directory, name + ".log"), "a", 0o600);
    const child = spawn(argv[0], argv.slice(1), {
      cwd: directory,
      env,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    child.on("error", (error) => {
      child.spawnError = error.message;
    });
    children.push(child);
    await log.close();
    await writeJson(path.join(directory, "owned-processes.json"), {
      processes: children.map((c) => ({ pid: c.pid || null, pgid: c.pid || null })),
    });
    return child;
  }
  async function ready(url, child) {
    const end = Date.now() + 45000;
    for (;;) {
      assert(
        !child.spawnError && child.exitCode === null && child.signalCode === null,
        "Owned process exited: " + (child.spawnError || child.exitCode || child.signalCode),
      );
      try {
        if ((await fetch(url, { signal: AbortSignal.timeout(1500) })).ok) return;
      } catch {}
      assert(Date.now() < end, "Owned service readiness failed: " + url);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  return {
    setProxy(value) {
      proxy = value;
    },
    async start(ctx, loc) {
      const web = await spawnOwned(
        [
          process.execPath,
          path.join(HERE, "http-server.mjs"),
          path.join(ASSETS, "fixtures/public"),
        ],
        ctx.env,
        "http",
      );
      await ready("http://127.0.0.1:28461/merlin-review.html", web);
      const chrome = process.env.WARM_EVAL_CHROME;
      assert(
        chrome && path.isAbsolute(chrome),
        "Parent must supply an installed full Chromium or headless-shell executable in WARM_EVAL_CHROME.",
      );
      const chromeEnv = { ...ctx.env };
      delete chromeEnv.OPENAI_API_KEY;
      const browser = await spawnOwned(
        [
          chrome,
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=" + loc.cdpPort,
          "--user-data-dir=" + path.join(directory, "browser-profile"),
          "about:blank",
        ],
        chromeEnv,
        "browser",
      );
      await ready("http://127.0.0.1:" + loc.cdpPort + "/json/version", browser);
      gateway = await startGateway(ctx, {
        onSpawn: (child) => {
          children.push(child);
        },
      });
      await writeJson(path.join(directory, "owned-processes.json"), {
        processes: children.map((c) => ({ pid: c.pid, pgid: c.pid })),
      });
      return gateway;
    },
    close() {
      return (closed ||= (async () => {
        const errors = [];
        const processStops = children
          .filter((child) => child !== gateway?.child)
          .map(async (child) => {
            try {
              await stopProcess(child);
            } catch (e) {
              errors.push({ resource: "process", pid: child.pid, message: e.message });
            }
          });
        try {
          await gateway?.stop();
        } catch (e) {
          errors.push({ resource: "gateway", message: e.message });
        }
        await Promise.all(processStops);
        try {
          await proxy?.close();
        } catch (e) {
          errors.push({ resource: "capture", message: e.message });
        }
        const proof = {
          errors,
          processes: children.map((c) => ({
            pid: c.pid || null,
            exitCode: c.exitCode,
            signalCode: c.signalCode,
            spawnError: c.spawnError || null,
          })),
        };
        await writeJson(path.join(directory, "cleanup.json"), proof);
        return proof;
      })());
    },
  };
}
