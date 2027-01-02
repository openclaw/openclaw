import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retainSandboxContainerUsage } from "../agents/sandbox/container-usage.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import { resolveSubagentSessionAttachmentRootDir } from "../agents/subagents/subagent-attachment-paths.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  claimAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
  releaseAgentRunContext,
  resetAgentRunRegistryForTest,
  retainQueuedAgentRunContext,
} from "../infra/agent-run-registry.js";
import {
  cleanScratch,
  closeScratchCleanupCursor,
  type ScratchCleanupCursor,
} from "../infra/scratch-cleanup.js";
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
    | {
        id: string;
        path: string;
        createdAt?: number;
        removedAt?: number;
        ownerKind?: string;
        ownerId?: string;
      }[]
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

it.runIf(process.platform === "darwin")(
  "expires coverage under the macOS system temp alias",
  async ({ onTestFinished }) => {
    const systemTemp = execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
    }).trim();
    const root = await fs.mkdtemp(path.join(systemTemp, "scratch-coverage-"));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const alias = (await fs.realpath(root)).replace(/^\/private/u, "");
    expect(alias).toMatch(/^\/var\/folders\//u);
    vi.stubEnv("TMPDIR", alias);
    const directory = path.join(root, "node-coverage-expired");
    const file = path.join(directory, "coverage.json");
    await fs.mkdir(directory);
    await fs.writeFile(file, "{}");
    const now = Date.now();
    const old = new Date(now - SCRATCH_TTL_MS - 1_000);
    await fs.utimes(file, old, old);
    await fs.utimes(directory, old, old);
    const prepared = await prepareScratchMaintenanceTargets(config);
    const cursor: ScratchCleanupCursor = {};
    try {
      const result = await cleanScratch({
        targets: prepared.targets.filter((target) => target.kind === "coverage"),
        now,
        assertCurrent: () => {},
        pause: async () => {},
        cursor,
      });
      expect(result).toMatchObject({ entriesRemoved: 1, deferred: 0 });
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await closeScratchCleanupCursor(cursor);
      prepared.release();
    }
  },
);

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

it("expires scratch in the sandbox copy of a removed worktree until it is restored", async () => {
  const tempDirs = createTrackedTempDirs();
  const state = await fs.realpath(await tempDirs.make("scratch-removed-projection-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const now = Date.now();
  const removed = "00000000-0000-4000-8000-000000000001";
  const active = "00000000-0000-4000-8000-000000000002";
  const orphan = "00000000-0000-4000-8000-000000000003";
  fixtures.records = [
    { id: removed, path: "/fixture/removed", removedAt: now },
    { id: active, path: "/fixture/live" },
  ];
  const expired = new Date(now - SCRATCH_TTL_MS - 1);
  const workspace = (id: string) => path.join(state, "worktree-projections", id, "workspace");
  const write = async (id: string, name: string) => {
    const file = path.join(workspace(id), name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "synthetic");
    await fs.utimes(file, expired, expired);
    return file;
  };
  const scratch = await write(removed, ".openclaw/tmp/proof.txt");
  const edit = await write(removed, "src/edit.ts");
  const live = await write(active, ".openclaw/tmp/proof.txt");
  const unknown = await write(orphan, ".openclaw/tmp/proof.txt");
  const sweep = async (beforeClean = () => {}) => {
    const { targets, release } = await prepareScratchMaintenanceTargets(config);
    const cursor: ScratchCleanupCursor = {};
    try {
      beforeClean();
      return await cleanScratch({
        targets: targets.filter((target) => target.root.startsWith(state)),
        now,
        cursor,
        assertCurrent() {},
        pause: async () => {},
      });
    } finally {
      release();
      await closeScratchCleanupCursor(cursor);
    }
  };
  try {
    const stat = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
      fixtures.revisions.set(removed, 1);
      throw new Error("missing fixture");
    });
    await sweep().catch(() => {});
    expect(fixtures.revisions.get(removed)).toBe(1);
    stat.mockRestore();
    expect(await fs.readFile(scratch, "utf8")).toBe("synthetic");
    await sweep(() => fixtures.revisions.set(removed, 2)).catch(() => {});
    expect(await fs.readFile(scratch, "utf8")).toBe("synthetic");
    expect((await sweep()).entriesRemoved).toBe(1);
    await expect(fs.stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    for (const file of [edit, live, unknown]) {
      expect(await fs.readFile(file, "utf8")).toBe("synthetic");
    }
  } finally {
    await tempDirs.cleanup();
  }
});
