import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createQaLiveLaneGateway } from "../../../../extensions/qa-lab/runtime-api.js";
import type { ManagedWorktreeRecord } from "../../../../src/agents/worktrees/types.js";
import { withinTest } from "../../../helpers/promise.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";
import { git, initializeRepository } from "./managed-worktrees-product-proof-fixture.js";

type WorkboardWorkspace = {
  kind: "worktree";
  path: string;
  branch?: string;
  sourcePath?: string;
  sourceBranch?: string;
};
type WorkboardCard = {
  id: string;
  runId?: string;
  status?: string;
  metadata?: { automation?: { workspace?: WorkboardWorkspace } };
};
type WorkboardCreateResult = { card: WorkboardCard };
type WorkboardListResult = { cards: WorkboardCard[] };
type WorkboardDispatchResult = {
  started: Array<{ cardId: string; runId: string; sessionKey: string; title: string }>;
  startFailures: Array<{ cardId: string; error: string; title: string }>;
};
type WorktreeListResult = { worktrees: ManagedWorktreeRecord[] };
type GatewayRunResult = { status?: unknown };

let gatewayOwner: ReturnType<typeof createQaLiveLaneGateway> | undefined;
let harness: Awaited<ReturnType<ReturnType<typeof createQaLiveLaneGateway>["start"]>> | undefined;

afterEach(async () => {
  if (gatewayOwner) {
    await stopQaGatewayFixture(gatewayOwner);
  }
  harness = undefined;
  gatewayOwner = undefined;
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function initializeRepositoryWithOrigin(root: string): Promise<string> {
  const remote = path.join(root, "origin.git");
  const { repo } = await initializeRepository(root, undefined, {
    stagePath: "README.md",
    commitMessage: "initialize Workboard worktree fixture",
  });
  await git(root, "init", "--bare", remote);
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-u", "origin", "main");
  await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  return repo;
}

async function startHarness(provider: "mock-openai" | "aimock" = "mock-openai") {
  gatewayOwner = createQaLiveLaneGateway();
  harness = await gatewayOwner.start({
    repoRoot: process.cwd(),
    providerMode: provider,
    primaryModel: `${provider}/gpt-5.6-luna`,
    alternateModel: `${provider}/gpt-5.6-luna`,
    transport: {
      requiredPluginIds: [],
      createGatewayConfig: () => ({}),
    },
    transportBaseUrl: "http://127.0.0.1",
    controlUiEnabled: false,
    mutateConfig: (config) => ({
      ...config,
      plugins: {
        ...config.plugins,
        allow: [...new Set([...(config.plugins?.allow ?? []), "workboard"])],
        entries: {
          ...config.plugins?.entries,
          workboard: { enabled: true },
        },
      },
    }),
  });
  return harness;
}

function managedWorktreeName(cardId: string): string {
  const suffix = cardId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-");
  return `wb-${suffix}`.slice(0, 64).replace(/-$/, "");
}

async function createCard(params: {
  boardId: string;
  repo: string;
  title: string;
}): Promise<WorkboardCard> {
  if (!harness) {
    throw new Error("QA gateway harness is not running");
  }
  const created = (await harness.gateway.call("workboard.cards.create", {
    title: params.title,
    status: "ready",
    agentId: "qa",
    boardId: params.boardId,
    workspace: { kind: "worktree", path: params.repo, branch: "main" },
  })) as WorkboardCreateResult;
  return created.card;
}

async function scriptWorkerCompletion(cardId: string, dirtyFile?: string) {
  const baseUrl = harness?.mock?.baseUrl;
  if (!baseUrl) {
    throw new Error("QA provider is not running");
  }
  const url = `${baseUrl}/__aimock/fixtures`;
  expect((await fetch(url, { method: "DELETE" })).ok).toBe(true);
  const calls = [
    ...(dirtyFile
      ? [{ name: "write", args: { path: dirtyFile, content: "retain this worktree\n" } }]
      : []),
    { name: "workboard_complete", args: { id: cardId, summary: "Worktree lifecycle completed." } },
  ];
  const toolCallId = (index: number) => `call_worktree_${index}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fixtures: [
        ...calls.map(({ name, args }, index) => ({
          match: index ? { toolCallId: toolCallId(index - 1) } : { hasToolResult: false },
          response: {
            toolCalls: [{ id: toolCallId(index), name, arguments: JSON.stringify(args) }],
          },
        })),
        { match: { toolCallId: toolCallId(calls.length - 1) }, response: { content: "Done." } },
      ],
    }),
  });
  expect(response.ok).toBe(true);
}

async function expectCompletedCard(boardId: string, id: string) {
  const result = (await harness?.gateway.call("workboard.cards.list", { boardId })) as
    | WorkboardListResult
    | undefined;
  expect(result?.cards.find((card) => card.id === id)?.status).toBe("done");
}

async function listWorktrees(): Promise<WorktreeListResult> {
  if (!harness) {
    throw new Error("QA gateway harness is not running");
  }
  return (await harness.gateway.call("worktrees.list", {})) as WorktreeListResult;
}

async function waitForMaterializedWorktree(params: {
  name: string;
  stateDir: string;
  dispatch: PromiseLike<unknown>;
  signal: AbortSignal;
}): Promise<string> {
  const worktreesRoot = path.join(params.stateDir, "worktrees");
  const inspect = async () => {
    const fingerprints = await fs.readdir(worktreesRoot, { withFileTypes: true }).catch(() => []);
    for (const fingerprint of fingerprints) {
      if (!fingerprint.isDirectory()) {
        continue;
      }
      const candidate = path.join(worktreesRoot, fingerprint.name, params.name);
      try {
        return await fs.realpath(candidate);
      } catch {}
    }
    return undefined;
  };
  const dispatched = Promise.resolve(params.dispatch).then(() => true);
  void dispatched.catch(() => {});
  const message = `timed out waiting for managed worktree ${params.name}`;
  try {
    for (;;) {
      params.signal.throwIfAborted();
      const materialized = await inspect();
      if (materialized) {
        return materialized;
      }
      if (await Promise.race([sleep(20, false, { signal: params.signal }), dispatched])) {
        const finalPath = await inspect();
        if (finalPath) {
          return finalPath;
        }
        throw new Error(message);
      }
    }
  } catch (error) {
    if (params.signal.aborted) {
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}

async function dispatchCardAndWaitForWorktree(params: {
  boardId: string;
  cardId: string;
  name: string;
  stateDir: string;
  signal: AbortSignal;
}): Promise<{ materializedPath: string; started: WorkboardDispatchResult["started"][number] }> {
  if (!harness) {
    throw new Error("QA gateway harness is not running");
  }
  const dispatchPromise = harness.gateway.call("workboard.cards.dispatch", {
    boardId: params.boardId,
  });
  const observation = new AbortController();
  const materializedPromise = waitForMaterializedWorktree({
    name: params.name,
    stateDir: params.stateDir,
    dispatch: dispatchPromise,
    signal: AbortSignal.any([params.signal, observation.signal]),
  });
  void materializedPromise.catch(() => {});
  try {
    const dispatch = (await withinTest(dispatchPromise, params.signal)) as WorkboardDispatchResult;
    expect(dispatch.startFailures).toEqual([]);
    expect(dispatch.started).toEqual([
      expect.objectContaining({ cardId: params.cardId, runId: expect.any(String) }),
    ]);
    return {
      materializedPath: await withinTest(materializedPromise, params.signal),
      started: dispatch.started[0]!,
    };
  } finally {
    observation.abort();
    await materializedPromise.catch(() => {});
  }
}

async function waitForWorktreeState(params: {
  id: string;
  predicate: (record: ManagedWorktreeRecord | undefined) => boolean;
  timeoutMs?: number;
}): Promise<ManagedWorktreeRecord | undefined> {
  const deadline = Date.now() + (params.timeoutMs ?? 10_000);
  let record: ManagedWorktreeRecord | undefined;
  while (Date.now() < deadline) {
    record = (await listWorktrees()).worktrees.find((entry) => entry.id === params.id);
    if (params.predicate(record)) {
      return record;
    }
    await sleep(50);
  }
  throw new Error(
    `timed out waiting for managed worktree state ${params.id}; last=${JSON.stringify({ present: Boolean(record), removedAt: record?.removedAt, snapshotRef: record?.snapshotRef, runEndCleanup: record?.runEndCleanup })}`,
  );
}

describe("managed worktrees Workboard-owner product proof", () => {
  it(
    "nudges a persisted future automation when a linked worker ends",
    { timeout: 120_000 },
    async () => {
      const activeHarness = await startHarness();
      const addResult = (await activeHarness.gateway.call("cron.add", {
        name: "Workboard event nudge proof",
        enabled: true,
        schedule: { kind: "cron", expr: "0 3 1 1 *", tz: "America/Los_Angeles" },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: "Workboard event nudge proof" },
      })) as { id: string };
      const boardId = "qa-event-nudge";
      await activeHarness.gateway.call("workboard.boards.upsert", {
        id: boardId,
        automationJobId: addResult.id,
      });
      const boards = (await activeHarness.gateway.call("workboard.boards.list", {})) as {
        boards: Array<{ id: string; automationJobId?: string }>;
      };
      expect(boards.boards).toContainEqual(
        expect.objectContaining({ id: boardId, automationJobId: addResult.id }),
      );
      const card = (await activeHarness.gateway.call("workboard.cards.create", {
        title: "Event nudge lifecycle",
        status: "ready",
        agentId: "qa",
        boardId,
      })) as WorkboardCreateResult;

      const dispatch = (await activeHarness.gateway.call("workboard.cards.dispatch", {
        boardId,
      })) as WorkboardDispatchResult;
      expect(dispatch.startFailures).toEqual([]);
      expect(dispatch.started).toEqual([
        expect.objectContaining({ cardId: card.card.id, runId: expect.any(String) }),
      ]);
      const terminal = (await activeHarness.gateway.call(
        "agent.wait",
        { runId: dispatch.started[0]!.runId, timeoutMs: 30_000 },
        { timeoutMs: 35_000 },
      )) as GatewayRunResult;
      expect(terminal.status).toBe("ok");

      const deadline = Date.now() + 15_000;
      let entries: unknown[] = [];
      let lifecycleStatus: string | undefined;
      while (Date.now() < deadline) {
        const cards = (await activeHarness.gateway.call("workboard.cards.list", {
          boardId,
        })) as WorkboardListResult;
        lifecycleStatus = cards.cards.find((entry) => entry.id === card.card.id)?.status;
        const runs = (await activeHarness.gateway.call("cron.runs", {
          id: addResult.id,
          limit: 5,
        })) as { entries?: unknown[] };
        entries = runs.entries ?? [];
        if (entries.length > 0) {
          break;
        }
        await sleep(50);
      }
      expect(lifecycleStatus).toBe("running");
      expect(entries, `card=${String(lifecycleStatus)}\n${activeHarness.gateway.logs()}`).toEqual([
        expect.objectContaining({ jobId: addResult.id, status: "ok" }),
      ]);
    },
  );

  it(
    "removes clean card worktrees and records dirty run-end retention",
    { timeout: 240_000 },
    async ({ signal }) => {
      const canonicalTmp = await fs.realpath(os.tmpdir());
      const fixtureRoot = tempDirs.make("openclaw-managed-worktree-workboard-", canonicalTmp);
      const repo = await initializeRepositoryWithOrigin(fixtureRoot);
      const activeHarness = await startHarness("aimock");
      const stateDir = path.join(await fs.realpath(activeHarness.gateway.tempRoot), "state");
      const boardId = "qa-worktree-clean";
      const title = "Clean worktree lifecycle";
      const card = await createCard({ boardId, repo, title });
      const name = managedWorktreeName(card.id);
      await scriptWorkerCompletion(card.id);

      const { materializedPath, started } = await dispatchCardAndWaitForWorktree({
        boardId,
        cardId: card.id,
        name,
        stateDir,
        signal,
      });

      const cards = (await activeHarness.gateway.call("workboard.cards.list", {
        boardId,
      })) as WorkboardListResult;
      const dispatchedCard = cards.cards.find((entry) => entry.id === card.id);
      const dispatchedWorkspace = dispatchedCard?.metadata?.automation?.workspace;
      expect(dispatchedWorkspace).toMatchObject({
        kind: "worktree",
        branch: `openclaw/${name}`,
        sourcePath: repo,
        sourceBranch: "main",
      });
      expect(await fs.realpath(dispatchedWorkspace?.path ?? "")).toBe(materializedPath);
      expect(dispatchedCard?.runId).toBe(started.runId);

      const activeRecord = (await listWorktrees()).worktrees.find(
        (record) => record.ownerKind === "workboard" && record.ownerId === card.id,
      );
      expect(activeRecord).toMatchObject({
        name,
        branch: `openclaw/${name}`,
        repoRoot: repo,
        ownerKind: "workboard",
        ownerId: card.id,
      });
      expect(await fs.realpath(activeRecord?.path ?? "")).toBe(materializedPath);

      const terminal = (await activeHarness.gateway.call(
        "agent.wait",
        { runId: started.runId, timeoutMs: 30_000 },
        { timeoutMs: 35_000 },
      )) as GatewayRunResult;
      expect(terminal.status).toBe("ok");

      await expectCompletedCard(boardId, card.id);
      const removed = await waitForWorktreeState({
        id: activeRecord?.id ?? "",
        predicate: (record) =>
          record?.removedAt !== undefined && record.runEndCleanup?.outcome === "removed-lossless",
        timeoutMs: 30_000,
      });
      expect(removed).toMatchObject({
        id: activeRecord?.id,
        snapshotRef: `refs/openclaw/snapshots/clean-v1/${activeRecord?.id}`,
        removedAt: expect.any(Number),
        runEndCleanup: {
          outcome: "removed-lossless",
          at: expect.any(Number),
        },
      });
      await expect(fs.access(materializedPath)).rejects.toMatchObject({ code: "ENOENT" });

      const dirtyBoardId = "qa-worktree-dirty";
      const dirtyTitle = "Dirty worktree retention";
      const dirtyCard = await createCard({ boardId: dirtyBoardId, repo, title: dirtyTitle });
      const dirtyName = managedWorktreeName(dirtyCard.id);
      const dirtyFile = "untracked-note.txt";
      await scriptWorkerCompletion(dirtyCard.id, dirtyFile);
      const { materializedPath: dirtyPath, started: dirtyStarted } =
        await dispatchCardAndWaitForWorktree({
          boardId: dirtyBoardId,
          cardId: dirtyCard.id,
          name: dirtyName,
          stateDir,
          signal,
        });
      const dirtyRecord = (await listWorktrees()).worktrees.find(
        (record) => record.ownerKind === "workboard" && record.ownerId === dirtyCard.id,
      );
      expect(dirtyRecord).toMatchObject({
        name: dirtyName,
        path: dirtyPath,
        ownerKind: "workboard",
        ownerId: dirtyCard.id,
      });

      const dirtyTerminal = (await activeHarness.gateway.call(
        "agent.wait",
        { runId: dirtyStarted.runId, timeoutMs: 30_000 },
        { timeoutMs: 35_000 },
      )) as GatewayRunResult;
      expect(dirtyTerminal.status).toBe("ok");

      await expectCompletedCard(dirtyBoardId, dirtyCard.id);
      const retained = await waitForWorktreeState({
        id: dirtyRecord?.id ?? "",
        predicate: (record) => record?.runEndCleanup?.outcome === "retained-dirty",
        timeoutMs: 30_000,
      });
      expect(retained).toMatchObject({
        id: dirtyRecord?.id,
        runEndCleanup: {
          outcome: "retained-dirty",
          at: expect.any(Number),
        },
      });
      expect(retained?.removedAt).toBeUndefined();
      await expect(fs.readFile(path.join(dirtyPath, dirtyFile), "utf8")).resolves.toBe(
        "retain this worktree\n",
      );
    },
  );
});
