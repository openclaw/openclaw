import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessionReads from "../../config/sessions/session-accessor.entry-read-runtime.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.sqlite-lifecycle.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { worktreesHandlers } from "../../gateway/server-methods/worktrees.js";
import { resolveSessionWorkerPlacementContext } from "../../gateway/session-worker-placement-context.js";
import { createSessionWorktreeBinding } from "../../gateway/session-worktree-binding.js";
import { RejectedLocalWorkspaceResultError } from "../../gateway/worker-environments/local-workspace-checkpoint.js";
import * as workspace from "../../gateway/worker-environments/local-workspace-projection.js";
import { createWorkerSessionPlacementStore } from "../../gateway/worker-environments/placement-store.js";
import { localWorkspaceBaseRefreshRef } from "../../gateway/worker-environments/workspace-result-inventory.js";
import { controllerGate } from "../../sessions/controller-core.test-support.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  isSessionControllerWorkActive,
  isSessionMutationActive,
} from "../../sessions/session-controller.lifecycle.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import * as checkoutGitOwner from "./checkout-git-config.js";
import * as checkoutInspection from "./checkout-inspection.js";
import { executeGitWorktreeOperation } from "./git-worktree-operations.runtime.js";
import * as gitOwner from "./git.js";
import { deferWorktreeCleanup } from "./registry-retirement.js";
import { updateRegistryWorktree } from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { acquireWorktreeRunLease } from "./run-lease.js";
import { ManagedWorktreeService } from "./service.js";
import {
  git,
  materializeManagedWorktreeFixture,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import type { ManagedWorktreeRecord, ManagedWorktreeRunEndCleanup } from "./types.js";

let placements: ReturnType<typeof createWorkerSessionPlacementStore>;
const key = "agent:main:conditional-cleanup";
const day = 24 * 60 * 60 * 1000;
const initialize = useManagedWorktreeTestRepository(async (repo) => {
  await fs.writeFile(path.join(repo, ".gitignore"), "ignored.txt\nnode_modules/\n");
  await fs.mkdir(path.join(repo, "excluded"));
  await fs.writeFile(path.join(repo, "excluded", "tracked.txt"), "sparse fixture\n");
  await git(repo, "add", ".gitignore", "excluded/tracked.txt");
  await git(repo, "commit", "-m", "ignore fixture files");
  await git(repo, "push", "origin", "main");
});
let stateDir: string;
let record: ManagedWorktreeRecord;
let service: ManagedWorktreeService;
let cutoff: number;
const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await cleanupSessionStateForTest({ stateDir });
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  }),
);
beforeEach(async () => {
  stateDir = temps.make("worktree-owner-conditional-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  setRuntimeConfigSnapshot({});
  placements = createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() });
  const repoRoot = await initialize(stateDir);
  cutoff = Date.now() - 2 * day;
  service = new ManagedWorktreeService({ env: process.env, getConfig: () => ({}) });
  const repository = await service.resolveRepositoryIdentity(repoRoot);
  record = await materializeManagedWorktreeFixture({
    env: process.env,
    stateDir,
    repoRoot,
    repoFingerprint: repository.fingerprint,
    name: "terminal",
    ownerKind: "session",
    ownerId: key,
    now: cutoff,
  });
  await ownerEntry();
});
const ownerEntry = (patch: Partial<SessionEntry> = {}) =>
  replaceSessionEntry(
    { agentId: "main", sessionKey: key },
    {
      sessionId: "terminal-owner",
      updatedAt: cutoff,
      status: "done",
      worktree: createSessionWorktreeBinding(record, record.repoRoot),
      ...patch,
    },
  );
const registry = () => getRegistryWorktree(process.env, record.id);
const noPendingRemoval = () =>
  expect(
    git(record.repoRoot, "show-ref", "--verify", `refs/openclaw/removals/${record.id}`),
  ).rejects.toThrow();
const afterInspection = (run: () => Promise<unknown>, kind = "lossless") => {
  const inspect = checkoutInspection.inspectManagedWorktreeCheckout;
  vi.spyOn(checkoutInspection, "inspectManagedWorktreeCheckout").mockImplementation(
    async (...args) => {
      const result = await inspect(...args);
      if (args[1] === kind) {
        await run();
      }
      return result;
    },
  );
};
const remove = () => {
  const options = { ownerCleanup: { terminalBefore: cutoff } };
  return service.removeIfLossless(record.id, options);
};

it.each([false, true])(
  "rechecks the terminal owner before preserving a rejected checkpoint (resumed: %s)",
  async (resumed) => {
    const rejection = new RejectedLocalWorkspaceResultError(
      "Workspace result exceeds the byte limit",
      false,
      "pending-result",
      record.path,
    );
    const settle = vi
      .spyOn(workspace, "withSettledLocalWorkspace")
      .mockImplementationOnce(async () => {
        if (resumed) {
          await ownerEntry({ lastActivityAt: Date.now() });
        }
        throw rejection;
      });
    if (resumed) {
      await expect(remove()).resolves.toBe(false);
      expect(registry()?.gcProtection).toBeUndefined();
      expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
    } else {
      await expect(remove()).rejects.toThrow("byte limit");
      expect(registry()?.cleanup).toMatchObject({
        state: "preserved",
        reason: expect.stringContaining("canonical workspace"),
        nextAttemptAt: null,
      });
      expect(registry()?.cleanup?.reason).toContain(
        "Lossless cleanup keeps the checkout protected",
      );
      expect(registry()?.cleanup?.reason).not.toMatch(/--retry-|repeat.*removal/);
      await expect(remove()).resolves.toBe(false);
    }
    expect(settle).toHaveBeenCalledTimes(1);
    await expect(fs.stat(record.path)).resolves.toBeDefined();
    await noPendingRemoval();
  },
);

it("reports the preserved base refresh on an ordinary lossless retry", async () => {
  const rejection = new RejectedLocalWorkspaceResultError(
    "Workspace result exceeds the byte limit",
    false,
    localWorkspaceBaseRefreshRef("b".repeat(64)),
    record.path,
  );
  const settle = vi.spyOn(workspace, "withSettledLocalWorkspace").mockRejectedValueOnce(rejection);
  await expect(service.removeIfLossless(record.id)).rejects.toThrow("byte limit");
  expect(registry()?.runEndCleanup?.outcome).toBe("failed");
  const preserved = registry()?.cleanup;
  let reported: ManagedWorktreeRunEndCleanup | undefined;
  await expect(
    service.removeIfLossless(record.id, {
      onCleanup: (cleanup) => {
        reported = cleanup;
      },
    }),
  ).resolves.toBe(false);
  expect({ reported, stored: registry()?.runEndCleanup, preserved }).toMatchObject({
    reported: { outcome: "retained-busy", reason: preserved?.reason },
    stored: { outcome: "retained-busy" },
    preserved: { state: "preserved", reason: expect.stringContaining("base refresh") },
  });
  expect(preserved?.reason).not.toContain("retry workspace preparation");
  expect(registry()?.cleanup).toEqual(preserved);
  expect(settle).toHaveBeenCalledTimes(1);
  await expect(fs.stat(record.path)).resolves.toBeDefined();
  await noPendingRemoval();
});

it("retains a terminal owner resumed after listing without a worktree lease", async () => {
  expect((await service.listRegistryRecords())[0]?.id).toBe(record.id);
  const scope = resolveSessionStorePathCore(undefined, { agentId: "main" });
  const gate = controllerGate();
  const turn = withSessionTurn(
    { storePath: scope, sessionKey: key, sessionId: "terminal-owner" },
    gate.run,
  );
  await gate.entered;
  try {
    expect(isSessionControllerWorkActive(scope, [key, "terminal-owner"])).toBe(true);
    await expect(remove()).resolves.toBe(false);
    expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
    expect(getRegistryWorktree(process.env, record.id)?.runEndCleanup?.outcome).toBe(
      "retained-busy",
    );
  } finally {
    gate.release();
    await turn;
  }
});

it("retains ignored user files outside snapshot custody", async () => {
  await fs.writeFile(path.join(record.path, "ignored.txt"), "only copy\n");
  await expect(remove()).resolves.toBe(false);
  expect(await fs.readFile(path.join(record.path, "ignored.txt"), "utf8")).toBe("only copy\n");
  expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
  await noPendingRemoval();
  await fs.unlink(path.join(record.path, "ignored.txt"));
  await expect(remove()).resolves.toBe(true);
});

it("retains an ignored provisioned file recreated after snapshot capture", async () => {
  const file = path.join(record.path, "ignored.txt");
  await updateRegistryWorktree(process.env, record.id, { provisionedPaths: ["ignored.txt"] });
  const inspect = checkoutInspection.inspectManagedWorktreeCheckout;
  vi.spyOn(checkoutInspection, "inspectManagedWorktreeCheckout").mockImplementation(
    async (...args) => {
      if (args[1] === "custody") {
        await fs.writeFile(file, "only copy", { flag: "wx" });
      }
      return inspect(...args);
    },
  );
  await expect(remove()).resolves.toBe(false);
  expect(await fs.readFile(file, "utf8")).toBe("only copy");
  expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
  await noPendingRemoval();
});

it.each(["lossless", "custody"])(
  "retains an owner binding changed after %s inspection",
  async (kind) => {
    afterInspection(() => ownerEntry({ worktree: undefined }), kind);
    await expect(remove()).resolves.toBe(false);
    expect(registry()?.removedAt).toBeUndefined();
    expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
    await noPendingRemoval();
  },
);

it.each(["controller", "placement", "activity"])(
  "retains %s activity admitted after inspection",
  async (activity) => {
    const gate = controllerGate();
    let turn: Promise<void> | undefined;
    afterInspection(async () => {
      if (activity === "controller") {
        turn = withSessionTurn(
          {
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            sessionKey: key,
            sessionId: "terminal-owner",
          },
          gate.run,
        );
        await gate.entered;
      } else if (activity === "placement") {
        await placements.startDispatch({
          sessionId: "terminal-owner",
          sessionKey: key,
          agentId: "main",
        });
      } else {
        await updateRegistryWorktree(process.env, record.id, { lastActiveAt: Date.now() });
        expect(registry()?.lastActiveAt).toBeGreaterThan(cutoff);
      }
    });
    try {
      let cleanup: ManagedWorktreeRunEndCleanup | undefined;
      await expect(
        service.removeIfLossless(record.id, {
          ownerCleanup: { terminalBefore: cutoff },
          onCleanup: (result) => {
            cleanup = result;
          },
        }),
      ).resolves.toBe(false);
      expect(cleanup).toMatchObject({ outcome: "retained-busy", reason: expect.any(String) });
      expect(registry()?.removedAt).toBeUndefined();
      await noPendingRemoval();
    } finally {
      gate.release();
      await turn;
    }
  },
);

it.each([
  "nonterminal",
  "recent",
  "ended-recent",
  "activity-recent",
  "started-recent",
  "missing",
  "unreadable",
  "worktree-recent",
])("requires positive terminal idle owner facts: %s", async (state) => {
  if (state === "nonterminal") {
    await ownerEntry({ status: undefined });
  }
  if (state === "ended-recent") {
    await ownerEntry({ endedAt: cutoff + 1 });
  }
  if (state === "activity-recent") {
    await ownerEntry({ lastActivityAt: cutoff + 1 });
  }
  if (state === "started-recent") {
    await ownerEntry({ sessionStartedAt: cutoff + 1 });
  }
  if (state === "recent") {
    await ownerEntry({ lastInteractionAt: cutoff + 1 });
  }
  if (state === "missing") {
    await deleteSessionEntryLifecycle({
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      target: { canonicalKey: key, storeKeys: [key] },
      archiveTranscript: false,
    });
  }
  if (state === "unreadable") {
    vi.spyOn(sessionReads, "readResolvedSessionStoreTargetsInWorker").mockRejectedValue(
      new Error("owner read unavailable"),
    );
  }
  if (state === "worktree-recent") {
    await updateRegistryWorktree(process.env, record.id, { lastActiveAt: cutoff + 1 });
  }
  await expect(remove()).resolves.toBe(false);
  expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
  await noPendingRemoval();
});

it("enforces 24 hours and permits equality at an older cutoff", async () => {
  await expect(
    service.removeIfLossless(record.id, { ownerCleanup: { terminalBefore: Date.now() } }),
  ).rejects.toThrow("24 hours");
  await expect(remove()).resolves.toBe(true);
  expect(registry()?.runEndCleanup?.outcome).toBe("removed-lossless");
  await expect(fs.stat(record.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("removes an eligible sparse checkout with tracked directories absent", async () => {
  await git(record.path, "sparse-checkout", "set", "--cone", "--sparse-index", "included");
  expect(await git(record.path, "ls-files", "--error-unmatch", "excluded/tracked.txt")).toBe(
    "excluded/tracked.txt",
  );
  await expect(fs.stat(path.join(record.path, "excluded"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(remove()).resolves.toBe(true);
  await expect(fs.stat(record.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains a checkout before reading owners from another placement store", async () => {
  const env = { ...process.env };
  const owner = new ManagedWorktreeService({ env, getConfig: () => ({}) });
  const read = vi.spyOn(sessionReads, "readResolvedSessionStoreTargetsInWorker");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(stateDir, "other-state"));
  try {
    await expect(
      owner.removeIfLossless(record.id, { ownerCleanup: { terminalBefore: cutoff } }),
    ).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  } finally {
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  }
  expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
  await expect(fs.stat(record.path)).resolves.toBeDefined();
  await noPendingRemoval();
});

it("retains a checkout when the cached placement store missed its active dispatch", async () => {
  await placements.startDispatch({ sessionId: "terminal-owner", sessionKey: key, agentId: "main" });
  const other = temps.make("worktree-other-placement-");
  try {
    vi.stubEnv("OPENCLAW_STATE_DIR", other);
    const cached = resolveSessionWorkerPlacementContext().workerSessionPlacementService;
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    expect(resolveSessionWorkerPlacementContext().workerSessionPlacementService).toBe(cached);
    await expect(remove()).resolves.toBe(false);
    expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
    await expect(fs.stat(record.path)).resolves.toBeDefined();
    await noPendingRemoval();
  } finally {
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await cleanupSessionStateForTest({ stateDir: other });
  }
});

it("allows a directory alias for the same placement database", async () => {
  const owner = new ManagedWorktreeService({ env: { ...process.env }, getConfig: () => ({}) });
  const alias = path.join(temps.make("worktree-placement-alias-"), "alias");
  await fs.symlink(
    await fs.realpath(stateDir),
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", alias);
  try {
    await expect(
      owner.removeIfLossless(record.id, { ownerCleanup: { terminalBefore: cutoff } }),
    ).resolves.toBe(true);
  } finally {
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  }
});

it("retains a checkout when the owner and registry name a different same-origin clone", async () => {
  const other = path.join(stateDir, "other-clone");
  await git(record.repoRoot, "clone", "--no-hardlinks", "--", record.repoRoot, other);
  const origin = await git(record.repoRoot, "config", "--get", "remote.origin.url");
  await git(other, "remote", "set-url", "origin", origin);
  const { repoRoot, fingerprint } = await service.resolveRepositoryIdentity(other);
  await updateRegistryWorktree(process.env, record.id, {
    repositoryIdentity: { repoRoot, repoFingerprint: fingerprint },
  });
  await ownerEntry({ worktree: createSessionWorktreeBinding({ ...record, repoRoot }, repoRoot) });

  await expect(remove()).resolves.toBe(false);
  expect(registry()).toMatchObject({ repoRoot, runEndCleanup: { outcome: "retained-busy" } });
  expect(await fs.readFile(path.join(record.path, "excluded/tracked.txt"), "utf8")).toBe(
    "sparse fixture\n",
  );
  await noPendingRemoval();
});

it("removes a terminal worktree after repairing its registered repository fingerprint", async () => {
  await updateRegistryWorktree(process.env, record.id, {
    repositoryIdentity: { repoRoot: record.repoRoot, repoFingerprint: "old-fingerprint" },
  });
  await expect(remove()).resolves.toBe(true);
  expect(registry()).toMatchObject({
    repoFingerprint: record.repoFingerprint,
    runEndCleanup: { outcome: "removed-lossless" },
  });
  await expect(fs.stat(record.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains an existing receipt when ordinary lossless removal cannot proceed", async () => {
  const previous = { outcome: "retained-dirty", at: cutoff } as const;
  await updateRegistryWorktree(process.env, record.id, { runEndCleanup: previous });
  await deferWorktreeCleanup(process.env, {
    observed: record,
    reason: "nested-repository",
    retry: { stage: "nested-repository", elapsedMs: 0, attempts: 1, retryAt: null },
  });
  await expect(service.removeIfLossless(record.id)).resolves.toBe(false);
  expect(registry()?.runEndCleanup).toEqual(previous);
  await noPendingRemoval();
});

it.each(["before", "after"])("excludes run leases in both directions: %s claim", async (when) => {
  if (when === "before") {
    const lease = await acquireWorktreeRunLease(record.id, { env: process.env });
    try {
      await updateRegistryWorktree(process.env, record.id, { lastActiveAt: cutoff });
      await expect(remove()).resolves.toBe(false);
      expect(registry()?.runEndCleanup?.outcome).toBe("retained-busy");
    } finally {
      await lease.release();
    }
  } else {
    afterInspection(() =>
      expect(acquireWorktreeRunLease(record.id, { env: process.env })).rejects.toThrow(/remov/i),
    );
    await expect(remove()).resolves.toBe(true);
  }
});

it.each(["node_modules", "dirty", "unpublished", "hidden", "nested", "protected", "retry-stop"])(
  "preserves existing protection: %s",
  async (state) => {
    if (state === "node_modules") {
      await fs.mkdir(path.join(record.path, state));
      await fs.writeFile(path.join(record.path, state, "user-file"), "only copy");
    }
    if (state === "dirty") {
      await fs.writeFile(path.join(record.path, "README.md"), "edit");
    }
    if (state === "unpublished") {
      await git(record.path, "commit", "--allow-empty", "-m", "local work");
    }
    if (state === "hidden") {
      await git(record.path, "update-index", "--assume-unchanged", "README.md");
      await fs.writeFile(path.join(record.path, "README.md"), "hidden edit");
    }
    if (state === "nested") {
      await fs.mkdir(path.join(record.path, "nested"));
      await git(path.join(record.path, "nested"), "init");
    }
    if (state === "protected" || state === "retry-stop") {
      await deferWorktreeCleanup(process.env, {
        observed: record,
        reason: "branch-moved",
        ...(state === "retry-stop"
          ? { retry: { stage: "nested-repository", elapsedMs: 0, attempts: 1, retryAt: null } }
          : {}),
      });
    }
    await expect(remove()).resolves.toBe(false);
    if (state === "hidden") {
      expect(registry()?.runEndCleanup?.outcome).toBe("retained-dirty");
      expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("hidden edit");
    }
    expect(registry()?.removedAt).toBeUndefined();
    await expect(fs.stat(record.path)).resolves.toBeDefined();
    await noPendingRemoval();
  },
);

it.each(["cancel", "failure", "unknown"])(
  "reports %s without a false removal receipt",
  async (kind) => {
    const abort = new AbortController();
    const error = Object.assign(
      new Error("injected " + kind),
      kind === "unknown" ? { code: "outcome-unknown" } : {},
    );
    afterInspection(async () => {
      if (kind === "cancel") {
        abort.abort(error);
      } else {
        throw error;
      }
    });
    await expect(
      service.removeIfLossless(record.id, {
        signal: abort.signal,
        ownerCleanup: { terminalBefore: cutoff },
      }),
    ).rejects.toThrow("injected " + kind);
    expect(registry()?.removedAt).toBeUndefined();
    expect(registry()?.runEndCleanup?.outcome).toBe(kind === "failure" ? "failed" : undefined);
    if (kind === "unknown") {
      await expect(acquireWorktreeRunLease(record.id, { env: process.env })).rejects.toThrow(
        /remov/i,
      );
    } else {
      const lease = await acquireWorktreeRunLease(record.id, { env: process.env });
      await lease.release();
    }
  },
);

it("returns structured retention then removal through the public RPC handler", async () => {
  const invoke = async () => {
    const respond = vi.fn();
    await worktreesHandlers["worktrees.remove"]!({
      params: { id: record.id, ifLossless: true, ownerCleanup: { terminalBefore: cutoff } },
      respond,
      context: { getRuntimeConfig: () => ({}) },
    } as never);
    return respond.mock.calls[0];
  };
  const previous = { outcome: "retained-dirty", at: cutoff } as const;
  await updateRegistryWorktree(process.env, record.id, { runEndCleanup: previous });
  expect(registry()?.runEndCleanup).toEqual(previous);
  await fs.writeFile(path.join(record.path, "ignored.txt"), "only copy");
  expect(await invoke()).toEqual([
    true,
    {
      removed: false,
      cleanup: {
        outcome: "retained-busy",
        at: expect.any(Number),
        reason: expect.stringContaining("ignored-files"),
      },
    },
    undefined,
  ]);
  expect(registry()?.runEndCleanup).toEqual({ outcome: "retained-busy", at: expect.any(Number) });
  await fs.unlink(path.join(record.path, "ignored.txt"));
  expect(await invoke()).toEqual([
    true,
    { removed: true, cleanup: { outcome: "removed-lossless", at: expect.any(Number) } },
    undefined,
  ]);
  await expect(fs.stat(record.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("settles an admitted deletion under the owner fence despite cancellation and changed facts", async () => {
  const abort = new AbortController();
  const withGit = checkoutGitOwner.withWorktreeGitConfig;
  vi.spyOn(checkoutGitOwner, "withWorktreeGitConfig").mockImplementation(
    (cwd, sourceOnly, guard, run) =>
      withGit(cwd, sourceOnly, guard, (policy) =>
        run(
          sourceOnly ? policy : { ...policy, run: gitOwner.runGit, require: gitOwner.requireGit },
        ),
      ),
  );
  const run = gitOwner.runGit;
  let deleted = false;
  vi.spyOn(gitOwner, "runGit").mockImplementation(async (cwd, args, options) => {
    const result = await run(cwd, args, options);
    if (args[0] === "worktree" && args[1] === "remove" && result.code === 0) {
      expect(
        isSessionMutationActive(resolveSessionStorePathCore(undefined, { agentId: "main" }), [
          key,
          "terminal-owner",
        ]),
      ).toBe(true);
      deleted = true;
      abort.abort(new Error("cancelled after deletion"));
      await ownerEntry({ endedAt: Date.now() });
    }
    return result;
  });
  await expect(
    service.removeIfLossless(record.id, {
      signal: abort.signal,
      ownerCleanup: { terminalBefore: cutoff },
    }),
  ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
  expect(deleted).toBe(true);
  expect(registry()).toMatchObject({
    removedAt: expect.any(Number),
    runEndCleanup: { outcome: "removed-lossless" },
  });
  await noPendingRemoval();
});

it.each(process.platform === "linux" ? ["device", "subvolume", "bind mount"] : ["device"])(
  "retains a tracked nested filesystem: %s",
  async (kind) => {
    const directory = path.join(record.path, "nested path");
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "keep.txt"), "nested data");
    await git(record.path, "add", "nested path/keep.txt");
    const inspect = () =>
      executeGitWorktreeOperation({
        type: "worktree.cleanup-inspection",
        input: { kind: "custody", checkoutPath: record.path },
      });
    await expect(inspect()).resolves.toEqual({ retainedReason: undefined });
    if (kind === "bind mount") {
      const readFile = fs.readFile;
      const mountInfo = (await readFile("/proc/self/mountinfo", "utf8")).trimEnd();
      const mounted = directory.replaceAll(" ", "\\040");
      vi.spyOn(fs, "readFile").mockImplementation((target, options) =>
        target === "/proc/self/mountinfo"
          ? Promise.resolve(
              `${mountInfo}\n99999 1 0:42 /source ${mounted} rw - btrfs /dev/mock rw\n`,
            )
          : readFile(target, options),
      );
      await expect(inspect()).resolves.toEqual({ retainedReason: "ignored-files" });
      expect(await fs.readFile(path.join(directory, "keep.txt"), "utf8")).toBe("nested data");
      return;
    }
    const statfs = await fs.statfs(record.path);
    const root = await fs.stat(record.path);
    Object.defineProperty(statfs, "type", { value: 0x9123683e });
    vi.spyOn(fs, "statfs").mockResolvedValue(statfs);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
      const stat = await lstat(target, options);
      if (target.toString() === directory) {
        Object.defineProperty(stat, kind === "device" ? "dev" : "ino", {
          value: kind === "device" ? root.dev + 1 : 256,
        });
      }
      return stat;
    });
    await expect(inspect()).resolves.toEqual({ retainedReason: "ignored-files" });
    expect(await fs.readFile(path.join(directory, "keep.txt"), "utf8")).toBe("nested data");
  },
);
