import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, vi } from "vitest";
import { getRegistryWorktree } from "../../agents/worktrees/registry.test-support.js";
import { managedWorktrees } from "../../agents/worktrees/service.js";
import { registerAuthorizedHostWorktreeSource } from "../../agents/worktrees/source-owner.js";
import * as hostIoPressure from "../../infra/host-io-pressure.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disposeSessionReadContexts } from "../server-methods/sessions-read-cache.test-support.js";
import { testState } from "../test-helpers.js";
import { startWorktreeMaintenance } from "../worktree-maintenance.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  seedLinearSessionTranscript,
  setupGatewaySessionsHandlerTestHarness,
} from "./server-sessions.test-helpers.js";

const execFileAsync = promisify(execFile);

async function initializeRemoteBackedGitSeed(root: string): Promise<void> {
  const workspace = path.join(root, "workspace");
  const remote = path.join(root, "remote.git");
  await fs.mkdir(workspace, { recursive: true });
  await execFileAsync("git", ["-C", workspace, "init", "-b", "main"]);
  await execFileAsync("git", ["-C", workspace, "config", "user.name", "OpenClaw Test"]);
  await execFileAsync("git", [
    "-C",
    workspace,
    "config",
    "user.email",
    "openclaw-test@example.invalid",
  ]);
  await fs.writeFile(path.join(workspace, "README.md"), "base\n");
  await execFileAsync("git", ["-C", workspace, "add", "README.md"]);
  await execFileAsync("git", ["-C", workspace, "commit", "-m", "initial"]);
  await execFileAsync("git", ["clone", "--bare", workspace, remote]);
  await execFileAsync("git", ["-C", workspace, "remote", "add", "origin", remote]);
  await execFileAsync("git", ["-C", workspace, "push", "-u", "origin", "main"]);
}

export function setupGatewaySessionsWorktreeTestHarness() {
  let seedRoot: string;
  const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness(async (makeTempDir) => {
    seedRoot = makeTempDir("openclaw-worktree-seed-");
    await initializeRemoteBackedGitSeed(seedRoot);
  });

  async function initializeRemoteBackedGitWorkspace(root: string): Promise<string> {
    const workspace = path.join(root, "workspace");
    const remote = path.join(root, "remote.git");
    // Only pristine contents are shared. Each case owns its Git metadata, remote,
    // and later managed worktrees; suite cleanup owns the never-mutated seed.
    await Promise.all([
      fs.cp(path.join(seedRoot, "workspace"), workspace, { recursive: true }),
      fs.cp(path.join(seedRoot, "remote.git"), remote, { recursive: true }),
    ]);
    await execFileAsync("git", ["-C", workspace, "remote", "set-url", "origin", remote]);
    return await fs.realpath(workspace);
  }

  async function createArchiveWorktreeFixture() {
    const state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-archive-worktree-",
    });
    const workspace = await initializeRemoteBackedGitWorkspace(state.root);
    closeOpenClawStateDatabaseForTest();
    await registerAuthorizedHostWorktreeSource({
      env: process.env,
      repoRoot: workspace,
      assertCurrent() {},
    });
    testState.agentConfig = { workspace };
    const { storePath } = await createSessionStoreDir();
    const created = await directSessionReq<{
      key: string;
      sessionId: string;
      worktree: { id: string; path: string; branch: string };
    }>(
      "sessions.create",
      { agentId: "main", worktree: true },
      { client: { connect: { scopes: ["operator.admin"] } } as never },
    );
    const worktreeId = created.payload?.worktree.id;
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    using _ = vi
      .spyOn(hostIoPressure, "createHostIoPressureProbe")
      .mockReturnValue(async () => false);
    const maintenance = startWorktreeMaintenance({
      scheduler,
      getRuntimeConfig: (await getGatewayConfigModule()).getRuntimeConfig,
      onComplete: vi.fn(),
      onError: vi.fn(),
    });
    await clock.advanceBy(130_000);
    // Finish the startup pass before tests exercise archive-triggered cleanup.
    await clock.advanceBy(0);
    onTestFinished(async () => {
      await maintenance.stop();
      await scheduler.stop();
      const record = worktreeId ? getRegistryWorktree(process.env, worktreeId) : undefined;
      if (record && record.removedAt === undefined) {
        await managedWorktrees.remove({
          id: record.id,
          reason: "test-cleanup",
          allowSnapshotLoss: true,
        });
      }
      await disposeSessionReadContexts();
      testState.agentConfig = undefined;
      await state.cleanup();
    });
    expect(created.ok).toBe(true);
    const { key, sessionId, worktree } = created.payload!;
    const transcriptScope = { storePath, sessionKey: key, sessionId };
    await seedLinearSessionTranscript({
      ...transcriptScope,
      contents: ["Preserve this conversation."],
    });
    const tickWorktreeMaintenance = async (milliseconds = 0) => {
      await clock.advanceBy(milliseconds);
    };
    const cleanupWorktrees = async () => {
      maintenance.request();
      await clock.advanceBy(60_000);
    };
    return {
      key,
      sessionId,
      storePath,
      transcriptScope,
      worktree,
      workspace,
      cleanupWorktrees,
      tickWorktreeMaintenance,
    };
  }

  return {
    createSessionStoreDir,
    createArchiveWorktreeFixture,
    initializeRemoteBackedGitWorkspace,
  };
}
