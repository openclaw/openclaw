import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { retainSandboxContainerUsage } from "../agents/sandbox/container-usage.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import { resolveSubagentSessionAttachmentRootDir } from "../agents/subagents/subagent-attachment-paths.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  claimAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
  releaseAgentRunContext,
  resetAgentRunRegistryForTest,
  retainQueuedAgentRunContext,
} from "../infra/agent-run-registry.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { prepareExecScratchDirectory } from "../infra/exec-scratch-filesystem.js";
import {
  cleanScratch,
  closeScratchCleanupCursor,
  type ScratchCleanupCursor,
} from "../infra/scratch-cleanup.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "../infra/sqlite-private-directory.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import {
  bindSessionControllerSource,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { SCRATCH_TTL_MS } from "../shared/scratch-expiry.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { prepareScratchMaintenanceTargets } from "./scratch-maintenance-custody.js";

const fixtures = vi.hoisted(() => ({
  release: vi.fn(),
  read: vi.fn(),
  revisions: new Map<string, number>(),
  projectRoot: "/fixture/project",
  busyRoot: "/fixture/busy",
  sandboxes: [] as { sessionKey: string; workspaceDir: string; backendId: string }[],
  librarySelections: undefined as SessionEntry["skillLibrarySelections"],
  records: undefined as
    | { id: string; path: string; createdAt?: number; ownerKind?: string; ownerId?: string }[]
    | undefined,
}));
// mock-isolation: Fixture inventory supplies local projection paths; run custody remains real.
vi.mock("../agents/sandbox/registry.js", () => ({
  readRegistry: async () => ({ entries: fixtures.sandboxes }),
}));
// mock-isolation: Fixed inventory replaces host database discovery; run custody remains real.
vi.mock("../agents/worktrees/registry-read.js", () => ({
  readWorktreeCleanupState: async () => ({
    records: fixtures.records ?? [
      { id: "busy", path: fixtures.busyRoot, ownerKind: "session", ownerId: "agent:main:busy" },
      { id: "idle", path: "/fixture/idle", ownerKind: "session", ownerId: "agent:main:idle" },
    ],
    leases: { liveScopes: [], staleScopes: [] },
  }),
}));
// mock-isolation: The fixed inventory has no database publication lifecycle.
vi.mock("../agents/worktrees/run-end-lifecycle.js", () => ({
  captureWorktreeRunEndContext: () => ({}),
  captureWorktreeRegistryAuthority: (_context: unknown, changes: { id: string }[]) => {
    const captured = changes.map(({ id }) => [id, fixtures.revisions.get(id) ?? 0] as const);
    return () => {
      if (captured.some(([id, revision]) => (fixtures.revisions.get(id) ?? 0) !== revision)) {
        throw new Error("registry authority changed");
      }
    };
  },
}));
// mock-isolation: Selected session metadata is fixture data, never a host database read.
vi.mock("../config/sessions/session-accessor.entry-read-runtime.js", () => ({
  readResolvedSessionStoreTargetsInWorker: fixtures.read,
}));
// mock-isolation: No real host project registry is used by this custody integration.
vi.mock("../projects/project-registry.js", () => ({
  listProjectRegistry: async () => [{ repoRoot: fixtures.projectRoot }],
}));
// mock-isolation: The fixture has no remote workers; real local run ownership drives protection.
vi.mock("./session-worker-placement-context.js", () => ({
  resolveSessionWorkerPlacementContext: () => ({
    workerSessionPlacementService: {
      prepareMaintenancePlacements: async () => ({
        placements: [],
        assertCurrent: () => {},
        release: fixtures.release,
      }),
    },
  }),
}));

beforeEach(() => {
  fixtures.librarySelections = undefined;
  fixtures.sandboxes = [];
  fixtures.records = undefined;
  fixtures.release.mockClear();
  fixtures.read.mockClear();
  fixtures.revisions.clear();
  fixtures.projectRoot = "/fixture/project";
  fixtures.busyRoot = "/fixture/busy";
  fixtures.read.mockImplementation(
    async ({ sessionKeys }: { sessionKeys: string[] }) =>
      new Map(
        sessionKeys.map((key) => [
          key,
          {
            canonicalKey: key,
            agentId: "main",
            entry: {
              sessionId: key,
              updatedAt: Date.now(),
              skillLibrarySelections: fixtures.librarySelections,
              spawnedCwd: key === "agent:main:busy" ? "/fixture/busy/nested" : "/fixture/idle",
            },
          },
        ]),
      ),
  );
});
afterEach(() => {
  resetAgentRunRegistryForTest();
  vi.unstubAllEnvs();
});
const config = { agents: { entries: { main: { workspace: "/fixture/project" } } } };

const tempCaptures = [
  `openclaw-plugin-captures-${"a".repeat(32)}-worker`,
  "openclaw-plugin-build-worker",
  "openclaw-model-catalog-worker",
];
const tempFallbackName = process.getuid ? `openclaw-${process.getuid()}` : "openclaw";
const stateEntries = [
  ...tempCaptures,
  "plugin-captures",
  "agent-cli",
  "agent-git",
  "agent-github",
  tempFallbackName,
  "node-workspace-transfer",
  "skill-uploads",
];

it.each([
  { overlap: "default state", keep: stateEntries },
  { overlap: "symlinked state", keep: stateEntries },
  { overlap: "host temp", keep: [...tempCaptures, tempFallbackName] },
  { overlap: "neither", keep: [] },
])("expires only disposable workspace scratch overlapping $overlap", async ({ overlap, keep }) => {
  const tempDirs = createTrackedTempDirs();
  onTestFinished(() => tempDirs.cleanup());
  const home = await fs.realpath(await tempDirs.make("scratch-home-"));
  const scratch = path.join(home, ".openclaw/tmp");
  await fs.mkdir(scratch, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  const state = path.join(home, "other-state");
  vi.stubEnv("OPENCLAW_STATE_DIR", overlap === "default state" ? undefined : state);
  if (overlap === "symlinked state") {
    await fs.symlink(path.join(home, ".openclaw"), state, "junction");
  }
  if (overlap === "host temp") {
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(key, scratch);
    }
  }
  const now = Date.now();
  const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
  for (const name of new Set([
    ...stateEntries,
    "openclaw",
    "ordinary",
    "openclaw-plugin-captures-invalid-build",
  ])) {
    const dir = path.join(scratch, name);
    await fs.mkdir(dir);
    const file = path.join(dir, "proof");
    await fs.writeFile(file, "proof");
    await fs.utimes(file, expired, expired);
    await fs.utimes(dir, expired, expired);
  }

  const prepared = await prepareScratchMaintenanceTargets({
    agents: { entries: { main: { workspace: home } } },
  });
  onTestFinished(prepared.release);
  const cursor: ScratchCleanupCursor = {};
  onTestFinished(() => closeScratchCleanupCursor(cursor));
  const result = await cleanScratch({
    targets: prepared.targets.filter((target) => target.root === home),
    now,
    cursor,
    assertCurrent() {},
    pause: async () => {},
  });
  expect(result).toMatchObject({ skippedLive: 0, deferred: 0, errors: [] });
  expect((await fs.readdir(scratch)).toSorted()).toEqual(keep.toSorted());
});

async function writeExpiredProof(file: string, now: number) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "proof");
  const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
  await fs.utimes(file, expired, expired);
}

it.skipIf(!process.getuid).each(["ordinary", "worker override", "SQLite cache"] as const)(
  "expires the bare openclaw directory unless selected for %s",
  async (owner) => {
    const tempDirs = createTrackedTempDirs();
    onTestFinished(() => tempDirs.cleanup());
    const home = await fs.realpath(await tempDirs.make("scratch-temp-root-owner-"));
    const state = path.join(home, ".openclaw");
    const scratch = path.join(state, "tmp");
    const bareRoot = path.join(scratch, "openclaw");
    const now = Date.now();
    const bare = path.join(bareRoot, "proof");
    const ordinary = path.join(scratch, "ordinary", "proof");
    await writeExpiredProof(bare, now);
    await writeExpiredProof(ordinary, now);
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    vi.stubEnv(
      "OPENCLAW_INTERNAL_WORKER_TMPDIR",
      owner === "worker override" ? bareRoot : undefined,
    );
    vi.stubEnv("XDG_CACHE_HOME", owner === "SQLite cache" ? scratch : path.join(home, "cache"));
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(key, path.join(home, "host-tmp"));
    }
    if (owner === "worker override") {
      expect(resolvePreferredOpenClawTmpDir({ stateDir: state })).toBe(bareRoot);
    } else if (owner === "SQLite cache") {
      expect(path.dirname(resolvePrivateSqliteSnapshotStagingRoot(process.env))).toBe(bareRoot);
    }
    const prepared = await prepareScratchMaintenanceTargets({
      agents: { entries: { main: { workspace: home } } },
    });
    onTestFinished(prepared.release);
    const cursor: ScratchCleanupCursor = {};
    onTestFinished(() => closeScratchCleanupCursor(cursor));
    const result = await cleanScratch({
      targets: prepared.targets.filter((target) => target.root === home),
      now,
      cursor,
      assertCurrent() {},
      pause: async () => {},
    });
    expect(result.errors).toEqual([]);
    if (owner === "ordinary") {
      await expect(fs.stat(bare)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(bare, "utf8")).toBe("proof");
    }
    await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["default", "profile", "custom state", "additional agent"] as const)(
  "expires producer-created scratch in the %s workspace after custody settles",
  async (layout) => {
    const tempDirs = createTrackedTempDirs();
    onTestFinished(() => tempDirs.cleanup());
    const home = await fs.realpath(await tempDirs.make("scratch-configured-workspace-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", layout === "profile" ? "scratch-profile" : undefined);
    vi.stubEnv(
      "OPENCLAW_STATE_DIR",
      layout === "custom state" ? path.join(home, "custom-state") : undefined,
    );
    const state = resolveStateDir();
    await fs.mkdir(state, { recursive: true });
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    const agentId = layout === "additional agent" ? "worker" : "main";
    if (layout === "additional agent") {
      cfg.agents!.entries!.worker = {};
    }
    const workspace = resolveAgentWorkspaceDir(cfg, agentId);
    expect(workspace).toBe(
      path.join(state, layout === "additional agent" ? "workspace-worker" : "workspace"),
    );
    await fs.mkdir(workspace, { recursive: true });
    const scratch = await prepareExecScratchDirectory(workspace, {
      preferredDir: path.join(state, "tmp"),
      stateDir: state,
    });
    expect(scratch).toBe(path.join(workspace, ".openclaw", "tmp"));
    const now = Date.now();
    const ordinary = path.join(scratch, "validation", "proof");
    await writeExpiredProof(ordinary, now);
    const input =
      layout === "default"
        ? reserveSessionControllerSource("agent:main:workspace-expiry", {
            policy: { mode: "followup" },
          })
        : undefined;
    if (input) {
      bindSessionControllerSource(
        input,
        createQueueTestRun(
          { prompt: "synthetic" },
          {
            agentId,
            sessionKey: "agent:main:workspace-expiry",
            workspaceDir: workspace,
            cwd: workspace,
          },
        ),
      );
      onTestFinished(async () => {
        retireSessionControllerInput(input);
        await input.settlement.promise;
      });
    }
    const prepared = await prepareScratchMaintenanceTargets(cfg);
    onTestFinished(prepared.release);
    const targets = prepared.targets.filter((target) => target.root === workspace);
    expect(targets).toHaveLength(1);
    const cursor: ScratchCleanupCursor = {};
    onTestFinished(() => closeScratchCleanupCursor(cursor));
    const sweep = () =>
      cleanScratch({ targets, now, cursor, assertCurrent() {}, pause: async () => {} });
    if (input) {
      expect(await sweep()).toMatchObject({ entriesRemoved: 0, skippedLive: 1, errors: [] });
      expect(await fs.readFile(ordinary, "utf8")).toBe("proof");
      retireSessionControllerInput(input);
      await input.settlement.promise;
    }
    expect(await sweep()).toMatchObject({ entriesRemoved: 1, skippedLive: 0, errors: [] });
    await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("keeps distinct case-sensitive state and workspace directories separate", async (context) => {
  const tempDirs = createTrackedTempDirs();
  onTestFinished(() => tempDirs.cleanup());
  const home = await fs.realpath(await tempDirs.make("scratch-case-sensitive-"));
  const workspace = path.join(home, "Repo");
  const other = path.join(home, "repo");
  await fs.mkdir(workspace);
  await fs.mkdir(other, { recursive: true });
  const [workspaceStat, otherStat] = await Promise.all([fs.stat(workspace), fs.stat(other)]);
  if (workspaceStat.dev === otherStat.dev && workspaceStat.ino === otherStat.ino) {
    context.skip("Requires distinct case-sensitive directories on the fixture volume");
  }
  const state = path.join(other, ".openclaw", "tmp");
  const now = Date.now();
  const owned = path.join(state, "persistent", "proof");
  await writeExpiredProof(owned, now);
  const scratch = await prepareExecScratchDirectory(workspace, {
    preferredDir: path.join(state, "tmp"),
    stateDir: state,
  });
  const ordinary = path.join(scratch, "validation", "proof");
  await writeExpiredProof(ordinary, now);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const prepared = await prepareScratchMaintenanceTargets({
    agents: { entries: { main: { workspace } } },
  });
  onTestFinished(prepared.release);
  const targets = prepared.targets.filter((target) => target.root === workspace);
  expect(targets).toHaveLength(1);
  const cursor: ScratchCleanupCursor = {};
  onTestFinished(() => closeScratchCleanupCursor(cursor));
  const result = await cleanScratch({
    targets,
    now,
    cursor,
    assertCurrent() {},
    pause: async () => {},
  });
  expect(result).toMatchObject({ entriesRemoved: 1, errors: [] });
  expect(await fs.readFile(owned, "utf8")).toBe("proof");
  await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
});

it("recognizes a case alias of the same state directory on case-insensitive volumes", async (context) => {
  const tempDirs = createTrackedTempDirs();
  onTestFinished(() => tempDirs.cleanup());
  const home = await fs.realpath(await tempDirs.make("scratch-case-alias-"));
  const workspace = path.join(home, "Repo");
  await fs.mkdir(workspace);
  const state = path.join(workspace, ".openclaw");
  const now = Date.now();
  const owned = path.join(state, "tmp", "plugin-captures", "proof");
  await writeExpiredProof(owned, now);
  const alias = path.join(home, "repo", ".openclaw");
  const aliasStat = await fs.stat(alias).catch(ignoreMissingPath);
  const stateStat = await fs.stat(state);
  if (!aliasStat || aliasStat.dev !== stateStat.dev || aliasStat.ino !== stateStat.ino) {
    context.skip("Requires a case-insensitive alias on the fixture volume");
  }
  const scratch = await prepareExecScratchDirectory(workspace, {
    preferredDir: path.join(state, "tmp"),
    stateDir: state,
  });
  expect(scratch).toBe(path.join(state, "tmp"));
  const ordinary = path.join(scratch, "validation", "proof");
  await writeExpiredProof(ordinary, now);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", alias);
  const prepared = await prepareScratchMaintenanceTargets({
    agents: { entries: { main: { workspace } } },
  });
  onTestFinished(prepared.release);
  const targets = prepared.targets.filter((target) => target.root === workspace);
  expect(targets).toHaveLength(1);
  const cursor: ScratchCleanupCursor = {};
  onTestFinished(() => closeScratchCleanupCursor(cursor));
  const result = await cleanScratch({
    targets,
    now,
    cursor,
    assertCurrent() {},
    pause: async () => {},
  });
  expect(result).toMatchObject({ entriesRemoved: 1, errors: [] });
  expect(await fs.readFile(owned, "utf8")).toBe("proof");
  expect(await fs.readFile(path.join(alias, "tmp", "plugin-captures", "proof"), "utf8")).toBe(
    "proof",
  );
  await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["state is scratch", "nested state", "nested host temp"] as const)(
  "retains owned trees for %s while expiring unrelated scratch",
  async (overlap) => {
    const tempDirs = createTrackedTempDirs();
    onTestFinished(() => tempDirs.cleanup());
    const home = await fs.realpath(await tempDirs.make("scratch-contained-state-"));
    const scratch = path.join(home, ".openclaw", "tmp");
    const now = Date.now();
    let state = overlap === "state is scratch" ? scratch : path.join(home, "state");
    let hostTmp = path.join(home, "host-tmp");
    let owned: string;
    if (overlap === "nested host temp") {
      hostTmp = path.join(scratch, "nested-temp", "host");
      owned = path.join(hostTmp, "other-owner", "proof");
    } else {
      if (overlap.startsWith("nested state")) {
        state = path.join(scratch, "nested-state", "state");
      }
      owned = path.join(state, "persistent", "proof");
    }
    await writeExpiredProof(owned, now);
    const ordinary = path.join(scratch, "ordinary", "proof");
    await writeExpiredProof(ordinary, now);
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(key, hostTmp);
    }
    const prepared = await prepareScratchMaintenanceTargets({
      agents: { entries: { main: { workspace: home } } },
    });
    onTestFinished(prepared.release);
    const cursor: ScratchCleanupCursor = {};
    onTestFinished(() => closeScratchCleanupCursor(cursor));
    const result = await cleanScratch({
      targets: prepared.targets.filter((target) => target.root === home),
      now,
      cursor,
      assertCurrent() {},
      pause: async () => {},
    });
    expect(result.errors).toEqual([]);
    expect(await fs.readFile(owned, "utf8")).toBe("proof");
    if (overlap === "state is scratch") {
      expect(await fs.readFile(ordinary, "utf8")).toBe("proof");
    } else {
      await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect((await fs.readdir(scratch)).some((name) => name.startsWith(".reclaim-"))).toBe(false);
  },
);

it.each([
  { owner: "state", direction: "into" },
  { owner: "state", direction: "out of" },
  { owner: "host temp", direction: "into" },
  { owner: "host temp", direction: "out of" },
])("retains a $owner alias pointing $direction scratch", async ({ owner, direction }) => {
  const tempDirs = createTrackedTempDirs();
  onTestFinished(() => tempDirs.cleanup());
  const home = await fs.realpath(await tempDirs.make("scratch-owned-alias-"));
  const scratch = path.join(home, ".openclaw", "tmp");
  const inside = path.join(scratch, "owned");
  const outside = path.join(home, "external-owner");
  const alias = direction === "into" ? outside : inside;
  const destination = direction === "into" ? inside : outside;
  const now = Date.now();
  const owned = path.join(destination, "persistent", "proof");
  await writeExpiredProof(owned, now);
  const ordinary = path.join(scratch, "ordinary", "proof");
  await writeExpiredProof(ordinary, now);
  await fs.symlink(destination, alias, "junction");
  const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
  await fs.lutimes(alias, expired, expired);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", owner === "state" ? alias : path.join(home, "state"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) {
    vi.stubEnv(key, owner === "host temp" ? alias : path.join(home, "host-tmp"));
  }
  const prepared = await prepareScratchMaintenanceTargets({
    agents: { entries: { main: { workspace: home } } },
  });
  onTestFinished(prepared.release);
  const cursor: ScratchCleanupCursor = {};
  onTestFinished(() => closeScratchCleanupCursor(cursor));
  const result = await cleanScratch({
    targets: prepared.targets.filter((target) => target.root === home),
    now,
    cursor,
    assertCurrent() {},
    pause: async () => {},
  });
  expect(result.errors).toEqual([]);
  expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
  expect(await fs.readlink(alias)).toBe(destination);
  expect(await fs.readFile(owned, "utf8")).toBe("proof");
  await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["inside to inside", "outside to inside", "unresolved to inside"] as const)(
  "protects captured state and a declared alias changed from %s",
  async (layout) => {
    const tempDirs = createTrackedTempDirs();
    onTestFinished(() => tempDirs.cleanup());
    const home = await fs.realpath(await tempDirs.make("scratch-state-alias-"));
    const scratch = path.join(home, ".openclaw", "tmp");
    const now = Date.now();
    const original =
      layout === "unresolved to inside"
        ? undefined
        : layout === "inside to inside"
          ? path.join(scratch, "original", "state")
          : path.join(home, "original-state");
    const replacement = path.join(scratch, "replacement", "state");
    const alias = path.join(home, "state-alias");
    if (original) {
      await writeExpiredProof(path.join(original, "proof"), now);
      await fs.symlink(original, alias, "junction");
    } else {
      await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await writeExpiredProof(path.join(replacement, "proof"), now);
    const ordinary = path.join(scratch, "ordinary", "proof");
    await writeExpiredProof(ordinary, now);
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_HOME", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", alias);
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(key, path.join(home, "host-tmp"));
    }
    const prepared = await prepareScratchMaintenanceTargets({
      agents: { entries: { main: { workspace: home } } },
    });
    onTestFinished(prepared.release);
    const selectedTarget = prepared.targets.find((entry) => entry.root === home);
    expect(selectedTarget?.denyMutations?.prefixes).toEqual(
      expect.arrayContaining([...(original ? [original] : []), alias]),
    );
    if (original) {
      await fs.unlink(alias);
    }
    await fs.symlink(replacement, alias, "junction");
    const cursor: ScratchCleanupCursor = {};
    onTestFinished(() => closeScratchCleanupCursor(cursor));
    const result = await cleanScratch({
      targets: prepared.targets.filter((target) => target.root === home),
      now,
      cursor,
      assertCurrent() {},
      pause: async () => {},
    });
    expect(result.errors.some((error) => error.includes("denied"))).toBe(true);
    for (const state of [...(original ? [original] : []), replacement]) {
      expect(await fs.readFile(path.join(state, "proof"), "utf8")).toBe("proof");
    }
    await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(scratch)).some((name) => name.startsWith(".reclaim-"))).toBe(false);
  },
);

it("retains state below a coverage directory and expires an unrelated coverage tree", async () => {
  const tempDirs = createTrackedTempDirs();
  onTestFinished(() => tempDirs.cleanup());
  const home = await fs.realpath(await tempDirs.make("scratch-coverage-state-"));
  const hostTmp = path.join(home, "host-tmp");
  const state = path.join(hostTmp, "node-coverage-owned", "state");
  const now = Date.now();
  const owned = path.join(state, "persistent", "proof");
  const ordinary = path.join(hostTmp, "node-coverage-expired", "proof");
  await writeExpiredProof(owned, now);
  await writeExpiredProof(ordinary, now);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  for (const key of ["TMPDIR", "TMP", "TEMP"]) {
    vi.stubEnv(key, hostTmp);
  }
  const prepared = await prepareScratchMaintenanceTargets({
    agents: { entries: { main: { workspace: home } } },
  });
  onTestFinished(prepared.release);
  const cursor: ScratchCleanupCursor = {};
  onTestFinished(() => closeScratchCleanupCursor(cursor));
  const result = await cleanScratch({
    targets: prepared.targets.filter((target) => target.kind === "coverage"),
    now,
    cursor,
    assertCurrent() {},
    pause: async () => {},
  });
  expect(result.errors).toEqual([]);
  expect(await fs.readFile(owned, "utf8")).toBe("proof");
  await expect(fs.stat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["shared", "attachment", "library"])(
  "expires %s sandbox scratch only after queued work settles",
  async (isolation) => {
    const tempDirs = createTrackedTempDirs();
    const workspaceRoot = await fs.realpath(await tempDirs.make("scratch-sandbox-custody-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceRoot, "state"));
    if (isolation === "attachment") {
      await fs.mkdir(
        resolveSubagentSessionAttachmentRootDir({
          agentId: "main",
          childSessionKey: "agent:main:busy",
        }),
        { recursive: true },
      );
    }
    if (isolation === "library") {
      fixtures.librarySelections = [
        {
          skillId: "00000000-0000-4000-8000-000000000001",
          revision: "a".repeat(64),
          name: "synthetic",
          ownerProfileId: null,
        },
      ];
    }
    const sandboxConfig = {
      ...config,
      agents: {
        ...config.agents,
        defaults: {
          sandbox: {
            mode: "all" as const,
            scope: "agent" as const,
            workspaceAccess: "none" as const,
            workspaceRoot,
          },
        },
      },
    };
    const selected = await resolveSandboxSession({
      config: sandboxConfig,
      sessionKey: "agent:main:busy",
      skillsSnapshot: { librarySelections: fixtures.librarySelections },
      preparedRuntimeStatus: resolvePreparedSandboxRuntimeStatus({
        cfg: sandboxConfig,
        sessionKey: "agent:main:busy",
        preparedSessionEntry: null,
      }),
    });
    if (!selected) {
      throw new Error("Expected sandbox session selection");
    }
    const { workspaceDir: root, scopeKey } = resolveSandboxWorkspaceLayoutPaths({
      cfg: selected.cfg,
      rawSessionKey: "agent:main:busy",
      agentId: "main",
      isolationSubject: selected.runtime.isolationSubject,
      workspaceDir: "/fixture/busy/nested",
    });
    const file = path.join(root, ".openclaw/tmp/validation/proof.txt");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "disposable");
    const now = Date.now();
    const expired = new Date(now - SCRATCH_TTL_MS - 1);
    await fs.utimes(file, expired, expired);
    fixtures.sandboxes = [
      { workspaceDir: root, sessionKey: scopeKey, backendId: "docker" },
      { workspaceDir: "/remote/scratch", sessionKey: "agent:main:remote", backendId: "ssh" },
    ];
    const input = reserveSessionControllerSource("agent:main:busy", {
      policy: { mode: "followup" },
    });
    const prepared = await prepareScratchMaintenanceTargets(sandboxConfig);
    const cursor: ScratchCleanupCursor = {};
    const targets = prepared.targets.filter((target) => target.root === root);
    const sweep = () =>
      cleanScratch({ targets, now, cursor, assertCurrent() {}, pause: async () => {} });
    try {
      expect(prepared.targets.some((target) => target.root === "/remote/scratch")).toBe(false);
      expect((await sweep()).skippedLive).toBe(1);
      expect(await fs.readFile(file, "utf8")).toBe("disposable");
      retireSessionControllerInput(input);
      await input.settlement.promise;
      const releaseContainer = retainSandboxContainerUsage(scopeKey);
      try {
        expect((await sweep()).skippedLive).toBe(1);
      } finally {
        releaseContainer();
      }
      prepared.release();
      fixtures.sandboxes = [];
      const queuedAgain = reserveSessionControllerSource("agent:main:busy", {
        policy: { mode: "followup" },
      });
      const afterRetirement = await prepareScratchMaintenanceTargets(sandboxConfig);
      try {
        const retiredTargets = afterRetirement.targets.filter((target) => target.root === root);
        expect(
          (
            await cleanScratch({
              targets: retiredTargets,
              now,
              cursor,
              assertCurrent() {},
              pause: async () => {},
            })
          ).skippedLive,
        ).toBe(1);
        retireSessionControllerInput(queuedAgain);
        await queuedAgain.settlement.promise;
        expect(
          (
            await cleanScratch({
              targets: retiredTargets,
              now,
              cursor,
              assertCurrent() {},
              pause: async () => {},
            })
          ).entriesRemoved,
        ).toBe(1);
      } finally {
        retireSessionControllerInput(queuedAgain);
        afterRetirement.release();
      }
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      retireSessionControllerInput(input);
      prepared.release();
      await closeScratchCleanupCursor(cursor);
      await tempDirs.cleanup();
    }
  },
);

it("drains expired base-clone scratch after work moves to a managed workspace", async () => {
  const tempDirs = createTrackedTempDirs();
  const root = await fs.realpath(await tempDirs.make("scratch-project-custody-"));
  fixtures.projectRoot = path.join(root, "project");
  fixtures.busyRoot = path.join(root, "managed");
  const now = Date.now();
  const files = await Promise.all(
    [fixtures.projectRoot, fixtures.busyRoot].map(async (checkout) => {
      const file = path.join(checkout, ".openclaw/tmp/old/build.txt");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "scratch");
      const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
      await fs.utimes(file, expired, expired);
      return file;
    }),
  );
  const unmanaged = await Promise.all(
    [".worktrees", ".openclaw/worktrees"].map(async (directory) => {
      const file = path.join(fixtures.projectRoot, directory, "manual", "source.txt");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "unowned work");
      return file;
    }),
  );
  const inputs = [fixtures.projectRoot, fixtures.busyRoot].map((workspaceDir, index) => {
    const key = `agent:main:cleanup-${index}`;
    const input = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
    bindSessionControllerSource(
      input,
      createQueueTestRun(
        { prompt: "synthetic" },
        { agentId: "main", sessionKey: key, workspaceDir, cwd: workspaceDir },
      ),
    );
    return input;
  });
  const prepared = await prepareScratchMaintenanceTargets(config);
  const cursor: ScratchCleanupCursor = {};
  const run = () =>
    cleanScratch({
      targets: prepared.targets.filter((target) =>
        [fixtures.projectRoot, fixtures.busyRoot].includes(target.root),
      ),
      now,
      assertCurrent: () => {},
      pause: async () => {},
      cursor,
    });
  try {
    expect(await run()).toMatchObject({ skippedLive: 2, entriesRemoved: 0 });
    retireSessionControllerInput(inputs[0]!);
    await inputs[0]!.settlement.promise;
    expect(await run()).toMatchObject({ skippedLive: 1, entriesRemoved: 1, bytesRemoved: 7 });
    await expect(fs.stat(files[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(files[1]!, "utf8")).toBe("scratch");
    for (const file of unmanaged) {
      expect(await fs.readFile(file, "utf8")).toBe("unowned work");
    }
  } finally {
    for (const input of inputs) {
      retireSessionControllerInput(input);
      await input.settlement.promise;
    }
    await closeScratchCleanupCursor(cursor);
    prepared.release();
    await tempDirs.cleanup();
  }
});

it.each(["running", "queued", "mailbox"] as const)(
  "protects only checkouts owned by %s work and releases protection",
  async (state) => {
    const runId = "scratch-run";
    const context = { sessionKey: "agent:main:busy", agentId: "main", sessionId: "busy-session" };
    let release: () => void | Promise<void>;
    if (state === "running") {
      const claim = claimAgentRunContext(runId, context, { trackOwner: true });
      release = () => releaseAgentRunContext(runId, claim);
    } else if (state === "queued") {
      registerAgentRunContext(runId, context);
      const queued = retainQueuedAgentRunContext(runId, getAgentRunLifecycleGeneration());
      release = () => queued?.("abandoned");
    } else {
      const input = reserveSessionControllerSource(context.sessionKey, {
        policy: { mode: "followup" },
      });
      release = async () => {
        retireSessionControllerInput(input);
        await input.settlement.promise;
      };
    }
    const prepared = await prepareScratchMaintenanceTargets(config);
    try {
      const live = () =>
        prepared.targets.filter((target) => target.isLive()).map((target) => target.root);
      expect(live()).toEqual([path.resolve("/fixture/busy")]);
      await release();
      expect(live()).toEqual([]);
      expect(
        prepared.targets.find((target) => target.root === path.resolve("/fixture/idle"))?.isLive(),
      ).toBe(false);
    } finally {
      await release();
      prepared.release();
    }
    expect(fixtures.release).toHaveBeenCalledOnce();
  },
);

it("keeps unrelated roots eligible while a newly admitted run binds its checkout", async () => {
  const prepared = await prepareScratchMaintenanceTargets(config);
  const claim = claimAgentRunContext(
    "new-run",
    { sessionKey: "agent:main:new" },
    { trackOwner: true },
  );
  try {
    const idle = prepared.targets[0]!;
    expect(idle.isLive()).toBe(false);
    expect(prepared.targets[2]!.isLive()).toBe(true);
    await idle.prepare?.();
    expect(idle.isLive()).toBe(true);
    expect(prepared.targets[1]!.isLive()).toBe(false);
  } finally {
    releaseAgentRunContext("new-run", claim);
    prepared.release();
  }
});

it("keeps unrelated checkouts eligible when another worktree acquires a lease", async () => {
  const prepared = await prepareScratchMaintenanceTargets(config);
  try {
    fixtures.revisions.set("busy", 1);
    fixtures.revisions.set("*", 1);
    expect(prepared.targets[0]!.isLive()).toBe(false);
    expect(() => prepared.targets[1]!.isLive()).toThrow("registry authority changed");
  } finally {
    prepared.release();
  }
});

it("publishes a late-bound queue workspace without rereading session metadata", async () => {
  const prepared = await prepareScratchMaintenanceTargets(config);
  expect(prepared.targets[0]!.isLive()).toBe(false);
  const input = reserveSessionControllerSource("agent:main:new", { policy: { mode: "followup" } });
  await prepared.targets[0]!.prepare?.();
  expect(prepared.targets[0]!.isLive()).toBe(true);
  bindSessionControllerSource(
    input,
    createQueueTestRun(
      { prompt: "synthetic" },
      {
        agentId: "main",
        sessionKey: "agent:main:new",
        workspaceDir: "/fixture/project",
        cwd: "/fixture/project/subdir",
      },
    ),
  );
  try {
    await prepared.targets[0]!.prepare?.();
    expect(prepared.targets[0]!.isLive()).toBe(false);
    expect(prepared.targets[2]!.isLive()).toBe(true);
    expect(fixtures.read).toHaveBeenCalledOnce();
  } finally {
    retireSessionControllerInput(input);
    await input.settlement.promise;
    prepared.release();
  }
});

it.each(["unbound", "running"] as const)(
  "retains both queued paths and %s session custody",
  async (state) => {
    const key = "agent:main:mixed";
    const bound = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
    bindSessionControllerSource(
      bound,
      createQueueTestRun(
        { prompt: "synthetic" },
        {
          agentId: "main",
          sessionKey: key,
          workspaceDir: "/fixture/project",
          cwd: "/fixture/project/subdir",
        },
      ),
    );
    const unbound =
      state === "unbound"
        ? reserveSessionControllerSource(key, { policy: { mode: "followup" } })
        : undefined;
    const claim =
      state === "running"
        ? claimAgentRunContext("mixed-run", { sessionKey: key }, { trackOwner: true })
        : undefined;
    const prepared = await prepareScratchMaintenanceTargets(config);
    try {
      expect(prepared.targets[0]!.isLive()).toBe(true);
      expect(prepared.targets[1]!.isLive()).toBe(false);
      expect(prepared.targets[2]!.isLive()).toBe(true);
    } finally {
      releaseAgentRunContext("mixed-run", claim);
      for (const input of [bound, ...(unbound ? [unbound] : [])]) {
        retireSessionControllerInput(input);
        await input.settlement.promise;
      }
      prepared.release();
    }
  },
);

it("reclaims old scratch across restarts before a newer checkout exhausts the candidate budget", async () => {
  const tempDirs = createTrackedTempDirs();
  const root = await fs.realpath(await tempDirs.make("scratch-restart-order-"));
  const recent = path.join(root, "recent");
  const older = path.join(root, "older");
  fixtures.records = [
    { id: "recent", path: recent },
    { id: "older", path: older },
  ];
  const now = Date.now();
  const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
  for (const checkout of [recent, older]) {
    const scratch = path.join(checkout, ".openclaw/tmp");
    await fs.mkdir(scratch, { recursive: true });
    for (let index = 0; index < 258; index++) {
      const file = path.join(scratch, String(index));
      await fs.writeFile(file, "scratch");
      if (checkout === older) {
        await fs.utimes(file, expired, expired);
      }
    }
  }
  try {
    for (const expected of [256, 2]) {
      const prepared = await prepareScratchMaintenanceTargets(config);
      const cursor: ScratchCleanupCursor = {};
      try {
        const result = await cleanScratch({
          targets: prepared.targets,
          now,
          cursor,
          assertCurrent: () => {},
          pause: async () => {},
        });
        expect(result.entriesRemoved).toBe(expected);
      } finally {
        await closeScratchCleanupCursor(cursor);
        prepared.release();
      }
    }
    expect(await fs.readdir(path.join(older, ".openclaw/tmp"))).toEqual([]);
    expect(await fs.readdir(path.join(recent, ".openclaw/tmp"))).toHaveLength(258);
  } finally {
    await tempDirs.cleanup();
  }
});

it.each(["missing", "stale", "unmapped"] as const)(
  "reclaims unrelated old roots under %s live bindings while preserving possible owners",
  async (binding) => {
    const tempDirs = createTrackedTempDirs();
    const root = await fs.realpath(await tempDirs.make("scratch-binding-churn-"));
    const now = Date.now();
    const startedAt = now - 1_000;
    const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
    const keys = ["old-idle", "busy", "new-idle"];
    fixtures.records = keys.map((key) => ({
      id: key,
      path: path.join(root, key),
      createdAt: key === "new-idle" ? now : startedAt - 1_000,
      ownerKind: "session",
      ownerId: `agent:main:${key}`,
    }));
    const files = await Promise.all(
      fixtures.records.map(async (record) => {
        const file = path.join(record.path, ".openclaw/tmp/expired/proof");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "expired scratch");
        await fs.utimes(file, expired, expired);
        return file;
      }),
    );
    const claim = claimAgentRunContext(
      "binding-churn",
      {
        ...(binding !== "missing"
          ? { sessionKey: `agent:main:${binding === "stale" ? "busy" : "unmapped"}` }
          : {}),
        registeredAt: startedAt,
      },
      { trackOwner: true },
    );
    fixtures.read.mockImplementation(async () => {
      sessionChanges.emit({ sessionKey: "agent:main:busy", scope: "session-entry" });
      return new Map();
    });
    let prepared: Awaited<ReturnType<typeof prepareScratchMaintenanceTargets>> | undefined;
    const cursor: ScratchCleanupCursor = {};
    try {
      prepared = await prepareScratchMaintenanceTargets(config);
      const result = await cleanScratch({
        targets: prepared.targets.filter((target) =>
          keys.some((key) => target.root === path.join(root, key)),
        ),
        now,
        cursor,
        assertCurrent: () => {},
        pause: async () => {},
      });
      expect(result).toMatchObject({ entriesRemoved: 2, skippedLive: 1, deferred: 0, errors: [] });
      const retained = binding === "stale" ? 1 : 2;
      for (let index = 0; index < files.length; index++) {
        if (index === retained) {
          expect(await fs.readFile(files[index]!, "utf8")).toBe("expired scratch");
        } else {
          await expect(fs.stat(files[index]!)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    } finally {
      releaseAgentRunContext("binding-churn", claim);
      await closeScratchCleanupCursor(cursor);
      prepared?.release();
      await tempDirs.cleanup();
    }
  },
);

it("preserves a successor's existing project scratch while its changed binding is unresolved", async () => {
  const tempDirs = createTrackedTempDirs();
  const root = await fs.realpath(await tempDirs.make("scratch-successor-custody-"));
  const previous = path.join(root, "previous");
  await fs.mkdir(previous);
  fixtures.projectRoot = path.join(root, "project");
  const unrelated = path.join(root, "unrelated");
  fixtures.records = [
    {
      id: "unrelated",
      path: unrelated,
      createdAt: 0,
      ownerKind: "session",
      ownerId: "agent:main:idle",
    },
  ];
  const now = Date.now();
  const expired = new Date(now - SCRATCH_TTL_MS - 1_000);
  const files = await Promise.all(
    [fixtures.projectRoot, unrelated].map(async (checkout) => {
      const file = path.join(checkout, ".openclaw/tmp/proof");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "expired scratch");
      await fs.utimes(file, expired, expired);
      return file;
    }),
  );
  const sessionKey = "agent:main:main";
  const predecessor = claimAgentRunContext(
    "predecessor",
    { sessionKey, agentId: "main" },
    { trackOwner: true },
  );
  let successor: string | undefined;
  let cwd = previous;
  let invalidate = false;
  fixtures.read.mockImplementation(async () => {
    const snapshot = new Map([
      [
        sessionKey,
        {
          canonicalKey: sessionKey,
          agentId: "main",
          entry: { sessionId: sessionKey, updatedAt: now, spawnedCwd: cwd },
        },
      ],
    ]);
    if (invalidate) {
      if (!successor) {
        releaseAgentRunContext("predecessor", predecessor);
        cwd = fixtures.projectRoot;
        successor = claimAgentRunContext(
          "successor",
          { sessionKey, agentId: "main" },
          { trackOwner: true },
        );
      }
      sessionChanges.emit({ sessionKey, scope: "session-entry" });
    }
    return snapshot;
  });
  let prepared: Awaited<ReturnType<typeof prepareScratchMaintenanceTargets>> | undefined;
  const cursor: ScratchCleanupCursor = {};
  try {
    prepared = await prepareScratchMaintenanceTargets({
      agents: { entries: { main: { workspace: previous } } },
    });
    const targets = prepared.targets.filter((target) =>
      [fixtures.projectRoot, unrelated].includes(target.root),
    );
    invalidate = true;
    sessionChanges.emit({ sessionKey, scope: "session-entry" });
    const run = () =>
      cleanScratch({ targets, now, cursor, assertCurrent: () => {}, pause: async () => {} });
    const result = await run();
    await expect(fs.stat(files[1]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(files[0]!, "utf8")).toBe("expired scratch");
    expect(result).toMatchObject({ entriesRemoved: 1, skippedLive: 1, deferred: 0, errors: [] });
    invalidate = false;
    releaseAgentRunContext("successor", successor);
    expect(await run()).toMatchObject({ entriesRemoved: 1, skippedLive: 0, errors: [] });
    await expect(fs.stat(files[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    releaseAgentRunContext("predecessor", predecessor);
    releaseAgentRunContext("successor", successor);
    await closeScratchCleanupCursor(cursor);
    prepared?.release();
    await tempDirs.cleanup();
  }
});
