/**
 * Run from the source checkout being measured:
 * node --import ./scripts/tsx.mjs scripts/perf/worktree-removal-refusal-measure.ts --root /task/proof
 * The script may live outside that checkout for a baseline run.
 * Separate first calls from retries. Pending integration must do zero manifest/snapshot
 * jobs and reduce elapsed time and main-thread active time. Oversized files must still
 * be refused and preserved, with no extra manifest/snapshot jobs.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { devNull, loadavg, platform } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { GatewayRequestHandlerOptions } from "../../src/gateway/server-methods/types.js";
import type { LocalWorkspaceOwner } from "../../src/gateway/worker-environments/local-workspace-types.js";

const { values } = parseArgs({ options: { root: { type: "string" } } });
assert(values.root, "--root must name task-owned fixture storage");
const fixture = await fs.mkdtemp(path.join(await fs.realpath(values.root), "worktree-refusal-"));
process.env.OPENCLAW_STATE_DIR = path.join(fixture, "state");
process.env.GIT_CONFIG_GLOBAL = devNull;
process.env.GIT_CONFIG_SYSTEM = devNull;
const source = (relative: string) => pathToFileURL(path.resolve("src", relative)).href;
const { requireGit } = (await import(
  source("agents/worktrees/git.ts")
)) as typeof import("../../src/agents/worktrees/git.js");
const { managedWorktrees } = (await import(
  source("agents/worktrees/service.ts")
)) as typeof import("../../src/agents/worktrees/service.js");
const { insertRegistryWorktree } = (await import(
  source("agents/worktrees/registry.ts")
)) as typeof import("../../src/agents/worktrees/registry.js");
const { worktreesHandlers } = (await import(
  source("gateway/server-methods/worktrees.ts")
)) as typeof import("../../src/gateway/server-methods/worktrees.js");
const { withLocalWorkspaceProjection } = (await import(
  source("gateway/worker-environments/local-workspace-projection.ts")
)) as typeof import("../../src/gateway/worker-environments/local-workspace-projection.js");
const { setRuntimeConfigSnapshot } = (await import(
  source("config/runtime-snapshot.ts")
)) as typeof import("../../src/config/runtime-snapshot.js");
const { drainGlobalSingletonLifecycleState } = (await import(
  source("shared/global-singleton.ts")
)) as typeof import("../../src/shared/global-singleton.js");

const tracked = 69_000;
const artifactBytes = 96 * 1024 * 1024;
const git = (cwd: string, ...args: string[]) => requireGit(cwd, args);
const repo = path.join(fixture, "repo");
const checkout = path.join(fixture, "checkout");
const gitOperations = channel("openclaw.git.operation");

try {
  setRuntimeConfigSnapshot({ worktreeAcceleration: false });

  await fs.mkdir(repo);
  await git(repo, "init", "--quiet", "-b", "main");
  await git(repo, "config", "user.name", "Synthetic Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  await fs.writeFile(path.join(repo, ".gitignore"), ".artifacts/\n");
  for (let start = 0; start < tracked; start += 250) {
    const directory = path.join(repo, "src", `module-${start / 250}`);
    await fs.mkdir(directory, { recursive: true });
    await Promise.all(
      Array.from({ length: Math.min(250, tracked - start) }, (_, offset) =>
        fs.writeFile(path.join(directory, `file-${offset}.txt`), `fixture ${start + offset}\n`),
      ),
    );
  }
  await git(repo, "add", ".");
  await git(repo, "commit", "--quiet", "-m", "Synthetic baseline");
  await git(repo, "worktree", "add", "--quiet", "-b", "openclaw/fixture", checkout);

  const owner: LocalWorkspaceOwner = {
    agentId: "main",
    sessionKey: "agent:main:dashboard:removal-benchmark",
    sessionId: randomUUID(),
    lifecycleRevision: null,
    assertCurrent: () => {},
    worktree: {
      id: randomUUID(),
      name: "fixture",
      repoFingerprint: (await managedWorktrees.resolveRepositoryIdentity(checkout)).fingerprint,
      repoRoot: repo,
      path: checkout,
      branch: "openclaw/fixture",
      baseRef: "main",
      ownerKind: "session",
      ownerId: "agent:main:dashboard:removal-benchmark",
      createdAt: 0,
      lastActiveAt: 0,
    },
  };
  await insertRegistryWorktree(process.env, owner.worktree, { provisionedPaths: [] });
  const projection = await withLocalWorkspaceProjection(owner, (state) => state.prepare());
  const artifact = path.join(projection, ".artifacts", "package.tgz");
  const mergeHead = path.resolve(
    checkout,
    await git(checkout, "rev-parse", "--git-path", "MERGE_HEAD"),
  );
  await fs.writeFile(mergeHead, (await git(checkout, "rev-parse", "HEAD")) + "\n");
  await fs.mkdir(path.join(checkout, ".artifacts"));
  await makeArtifact(path.join(checkout, ".artifacts", "host-only.tgz"));

  console.log(
    JSON.stringify({
      tracked: tracked + 1,
      artifactBytes,
      platform: platform(),
      loadavg: loadavg(),
    }),
  );
  for (const scenario of ["pending integration", "oversized file"] as const) {
    if (scenario === "oversized file") {
      await fs.unlink(mergeHead);
      await fs.mkdir(path.dirname(artifact), { recursive: true });
      await makeArtifact(artifact);
    }
    for (let sample = 0; sample < 6; sample++) {
      const operations: Record<string, number> = {};
      const observe = (event: unknown) => {
        if (typeof event !== "object" || !event || !("operation" in event)) {
          return;
        }
        const { operation } = event;
        if (typeof operation !== "string") {
          return;
        }
        if (operation.startsWith("workspace.") || operation === "worktree.snapshot") {
          operations[operation] = (operations[operation] ?? 0) + 1;
        }
      };
      const interval = 5;
      let tick = performance.now();
      let maxDelayMs = 0;
      let totalDelayMs = 0;
      const heartbeat = setInterval(() => {
        const now = performance.now();
        const overage = Math.max(0, now - tick - interval);
        totalDelayMs += overage;
        maxDelayMs = Math.max(maxDelayMs, overage);
        tick = now;
      }, interval);
      const req = { type: "req" as const, id: "fixture", method: "worktrees.remove" };
      let message: string | undefined;
      const respond: GatewayRequestHandlerOptions["respond"] = (ok, _payload, error) => {
        assert(!ok, "removal should be refused");
        message = error?.message;
      };
      const started = performance.now();
      const utilization = performance.eventLoopUtilization();
      gitOperations.subscribe(observe);
      try {
        await worktreesHandlers["worktrees.remove"]!({
          req,
          params: { id: owner.worktree.id },
          respond,
          client: null,
          isWebchatConnect: () => false,
          get context(): never {
            throw new Error("This fixture does not use the Gateway server context");
          },
        });
      } finally {
        gitOperations.unsubscribe(observe);
      }
      const elapsedMs = performance.now() - started;
      const mainThreadActiveMs = performance.eventLoopUtilization(utilization).active;
      await delay(interval);
      clearInterval(heartbeat);
      assert.match(
        message ?? "",
        scenario === "pending integration"
          ? /Workspace integration is pending/
          : /Cloud workspace result is too large/,
      );
      assert.equal(
        (await fs.stat(scenario === "pending integration" ? mergeHead : artifact)).isFile(),
        true,
      );
      console.log(
        JSON.stringify({
          scenario,
          sample,
          elapsedMs,
          mainThreadActiveMs,
          maxDelayMs,
          totalDelayMs,
          operations,
          message,
        }),
      );
    }
  }
} finally {
  await drainGlobalSingletonLifecycleState();
  await fs.rm(fixture, { recursive: true, force: true });
}

async function makeArtifact(filename: string) {
  await fs.writeFile(filename, "synthetic artifact\n");
  await fs.truncate(filename, artifactBytes);
}
