import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/upsert-with-lock.js";
import { createAgentCleanupScope } from "../../agents/run-cleanup-timeout.js";
import { prepareCombinedSessionStoreForGatewayAsync } from "../../config/sessions/combined-store-gateway-read.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import * as stateOwner from "../../infra/gateway-state-owner.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import * as agentDatabaseDisposal from "../../state/openclaw-agent-db-disposal.js";
import { withAgentDatabaseCloseFence } from "../../state/openclaw-agent-db-resources.js";
import * as agentDatabase from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disposeAuthProbeDirectory } from "./list.probe.cleanup.js";
import { runAuthProbes, withAuthProbeStateOwnership } from "./list.probe.js";

const runner = vi.hoisted(() =>
  vi.fn<(params: { agentDir: string; abortSignal?: AbortSignal }) => Promise<{ text: string }>>(),
);
// mock-isolation: Controlled completion tails exercise cleanup without starting inference.
vi.mock("../../agents/isolated-completion.js", () => ({ runIsolatedCompletion: runner }));

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
const provider = { apiKey: "config-key", baseUrl: "https://probe.invalid", models: [] };
async function expectOwnership(held: boolean) {
  const owner = await readActiveGatewayLockIdentity({ env: state.env, includeEmbedded: true });
  expect(owner?.pid).toBe(held ? process.pid : undefined);
}
beforeEach(async () => {
  state = await createOpenClawTestState({
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  runner.mockReset();
  await state.cleanup();
});

describe.runIf(process.platform === "linux")("probe database descriptor cleanup", () => {
  it("retires the probe database descriptor before unlinking its directory", async () => {
    const ownedDir = state.path("openclaw-auth-probe-fd");
    await fs.promises.mkdir(ownedDir, { recursive: true });
    const updated = await upsertAuthProfileWithLock({
      profileId: "probe-control:direct",
      credential: { type: "api_key", provider: "probe-control", key: "synthetic" },
      agentDir: ownedDir,
      stateDir: state.stateDir,
    });
    expect(updated).toBeTruthy();
    await disposeAuthProbeDirectory(ownedDir, state.env);
    const leaked = fs
      .readdirSync("/proc/self/fd")
      .map((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`);
        } catch {
          return "";
        }
      })
      .filter(
        (target) => target.includes("openclaw-auth-probe-fd") && target.includes("(deleted)"),
      );
    expect(leaked).toEqual([]);
  });
});

async function probeParams(concurrency: number) {
  const cfg: OpenClawConfig = { models: { providers: { "probe-control": provider } } };
  await state.writeConfig(cfg);
  return {
    cfg,
    agentId: "main",
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    providers: ["probe-control"],
    modelCandidates: ["probe-control/probe-model"],
    options: {
      provider: "probe-control",
      includeDirectKeys: true,
      timeoutMs: 10_000,
      concurrency,
      maxTokens: 8,
    },
    stateOwnership: { mode: "exclusive" as const },
  };
}

it("holds state ownership until an in-flight sibling settles after progress rejects the batch", async () => {
  const params = await probeParams(2);
  const profile = { type: "api_key", provider: "probe-control", key: "stored-key" };
  await state.writeAuthProfiles({ version: 1, profiles: { "probe-control:stored": profile } });
  const firstStarted = createDeferredCore<AbortSignal | undefined>();
  const finishFirst = createDeferredCore();
  runner.mockImplementation(async ({ abortSignal }) => {
    firstStarted.resolve(abortSignal);
    await finishFirst.promise;
    return { text: "OK" };
  });
  const parent = new AsyncWorkScope();
  const original = new Error("synthetic progress failure");
  let starts = 0;
  let operation: Promise<unknown> | undefined;
  try {
    operation = parent.track(() =>
      runAuthProbes({
        ...params,
        onProgress(update) {
          if (update.label && ++starts === 2) {
            throw original;
          }
        },
      }),
    );
    await firstStarted.promise;
    await expectOwnership(true);
    finishFirst.resolve();
    await expect(operation).rejects.toBe(original);
    await parent.drain();
    await expectOwnership(false);
  } finally {
    finishFirst.resolve();
    await operation?.catch(() => {});
    await parent.drain();
  }
});

it("retains failed probe custody until disposal is explicitly settled", async () => {
  const params = await probeParams(1);
  const original = new Error("synthetic database disposal failure");
  let stagedDir: string | undefined;
  runner.mockImplementation(async ({ agentDir }) => {
    stagedDir = agentDir;
    return { text: "OK" };
  });
  const dispose = agentDatabaseDisposal.disposeOpenClawAgentDatabaseByPath;
  const close = vi
    .spyOn(agentDatabaseDisposal, "disposeOpenClawAgentDatabaseByPath")
    .mockImplementation(async (pathname, options) => {
      const closed = await dispose(pathname, options);
      if (stagedDir && pathname.startsWith(stagedDir + path.sep)) {
        throw original;
      }
      return closed;
    });
  const borrow = stateOwner.tryBorrowGatewayStateOwner;
  let retained: ReturnType<typeof borrow>;
  vi.spyOn(stateOwner, "tryBorrowGatewayStateOwner").mockImplementation((databasePath) => {
    const lease = borrow(databasePath);
    if (lease) {
      retained = lease;
    }
    return lease;
  });
  const cleanup = createAgentCleanupScope();
  try {
    await expect(cleanup.run(() => runAuthProbes(params))).rejects.toMatchObject({
      cause: original,
    });
    expect(fs.existsSync(stagedDir!)).toBe(true);
    await expectOwnership(true);
    expect(cleanup.outcome).toBe("uncertain");
    expect(() => openOpenClawStateDatabase({ env: state.env })).toThrow(
      "maintenance ownership without an active schema lease or maintenance scope",
    );
    if (!retained) {
      throw new Error("Failed probe cleanup did not retain its actual state lease");
    }
    expect(
      retained.run(() =>
        agentDatabase
          .listOpenClawRegisteredAgentDatabases({ env: state.env })
          .some((entry) => entry.path.startsWith(stagedDir! + path.sep)),
      ),
    ).toBe(false);
  } finally {
    close.mockRestore();
    const directory = stagedDir;
    if (directory) {
      const settle = async () => {
        await dispose(path.join(directory, "openclaw-agent.sqlite"), { env: state.env });
        await fs.promises.rm(directory, { recursive: true, force: true });
      };
      await (retained ? retained.run(settle) : settle());
    }
    retained?.release();
  }
  await expectOwnership(false);
});

it("does not acquire probe state from a closed caller scope", async () => {
  const parent = new AsyncWorkScope();
  const inParent = parent.run(() => AsyncLocalStorage.snapshot());
  await parent.drain();
  const run = vi.fn(async () => undefined);
  await expect(
    inParent(() => withAuthProbeStateOwnership({ mode: "exclusive" }, run)),
  ).rejects.toThrow("Async work scope is closed");
  expect(run).not.toHaveBeenCalled();
  await expectOwnership(false);
});

it("keeps ephemeral auth-probe databases out of discovery while preserving durable probe-named stores and ignoring unused temp overrides", async () => {
  const params = await probeParams(1);
  const customTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openclaw-probe-tmproot-"));
  const invalidUnusedTmpFile = path.join(state.workspaceDir, "unused-tmp-file");
  await fs.promises.writeFile(invalidUnusedTmpFile, "not-a-directory");
  const activeTempEnvKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const envWithUnusedTmp: NodeJS.ProcessEnv = {
    ...state.env,
    [activeTempEnvKey]: customTmp,
    TMP: path.join(invalidUnusedTmpFile, "nested"),
  };

  let stagedDir: string | undefined;
  let registeredDuringProbe: string[] = [];
  let concurrentReadSucceeded = false;

  runner.mockImplementation(async ({ agentDir }) => {
    stagedDir = agentDir;
    const probeDbPath = path.join(agentDir, "openclaw-agent.sqlite");
    registeredDuringProbe = agentDatabase
      .listOpenClawRegisteredAgentDatabases({ env: state.env })
      .map((entry) => entry.path);
    await withAgentDatabaseCloseFence({ path: probeDbPath }, async () => {
      await prepareCombinedSessionStoreForGatewayAsync(params.cfg, {});
      concurrentReadSucceeded = true;
    });
    return { text: "OK" };
  });

  const result = await runAuthProbes(params);
  expect(result.results).toMatchObject([{ status: "ok" }]);
  expect(stagedDir).toContain("openclaw-auth-probe-");
  expect(registeredDuringProbe.some((entry) => entry.includes("openclaw-auth-probe-"))).toBe(false);
  expect(concurrentReadSucceeded).toBe(true);
  expect(fs.existsSync(stagedDir!)).toBe(false);

  const durableProbeNamedDir = path.join(customTmp, "openclaw-auth-probe-team");
  await fs.promises.mkdir(durableProbeNamedDir, { recursive: true });
  const durableProbeNamedDbPath = path.join(durableProbeNamedDir, "openclaw-agent.sqlite");
  const missingStaleProbeDbPath = path.join(
    customTmp,
    "openclaw-auth-probe-stale1",
    "openclaw-agent.sqlite",
  );
  const previousActiveTemp = process.env[activeTempEnvKey];
  const previousTmp = process.env.TMP;
  process.env[activeTempEnvKey] = customTmp;
  process.env.TMP = envWithUnusedTmp.TMP;
  try {
    await upsertAuthProfileWithLock({
      profileId: "probe-control:durable-probe-named",
      credential: { type: "api_key", provider: "probe-control", key: "stored-key" },
      agentDir: durableProbeNamedDir,
    });
    expect(
      agentDatabase
        .listOpenClawRegisteredAgentDatabases({ env: envWithUnusedTmp })
        .some((entry) => entry.path === durableProbeNamedDbPath),
    ).toBe(true);

    const stateDb = openOpenClawStateDatabase({ env: envWithUnusedTmp });
    stateDb.db
      .prepare(
        "INSERT OR REPLACE INTO agent_databases (agent_id, path, schema_version, last_seen_at, size_bytes) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "custom-staleprobe",
        missingStaleProbeDbPath,
        OPENCLAW_AGENT_SCHEMA_VERSION,
        Date.now(),
        null,
      );

    const prepared = await withAgentDatabaseCloseFence({ path: missingStaleProbeDbPath }, () =>
      prepareCombinedSessionStoreForGatewayAsync(params.cfg, { configuredAgentsOnly: true }),
    );
    const discoveredPaths = [
      ...prepared.prepared.targets.durableTargets.map((target) => target.storePath),
      ...prepared.prepared.reads.map((read) => read.storeTarget.storePath),
    ];
    expect(discoveredPaths.some((entry) => entry.includes("openclaw-auth-probe-stale1"))).toBe(
      false,
    );
    expect(discoveredPaths.some((entry) => entry.includes("openclaw-auth-probe-team"))).toBe(true);

    await expect(
      withAgentDatabaseCloseFence({ path: durableProbeNamedDbPath }, () =>
        prepareCombinedSessionStoreForGatewayAsync(params.cfg, { configuredAgentsOnly: true }),
      ),
    ).rejects.toThrow("Agent database resources are closing");
  } finally {
    if (previousActiveTemp === undefined) {
      delete process.env[activeTempEnvKey];
    } else {
      process.env[activeTempEnvKey] = previousActiveTemp;
    }
    if (previousTmp === undefined) {
      delete process.env.TMP;
    } else {
      process.env.TMP = previousTmp;
    }
    await agentDatabaseDisposal.disposeOpenClawAgentDatabaseByPath(durableProbeNamedDbPath, {
      env: state.env,
    });
    await fs.promises.rm(customTmp, { recursive: true, force: true });
  }
});
