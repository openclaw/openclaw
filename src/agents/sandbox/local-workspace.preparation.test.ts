import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { projectionOperations } from "../../gateway/worker-environments/local-workspace-state.js";
import type { LocalWorkspaceOwner } from "../../gateway/worker-environments/local-workspace-types.js";
import { withOpenClawStateLeaseAsync } from "../../state/openclaw-state-lease.js";
import { createTestCheckpoint } from "../entered-gate.test-support.js";
import * as allocation from "../worktrees/allocation.js";
import { WORKTREE_MUTATION_LEASE_SCOPE } from "../worktrees/capacity-contract.js";
import {
  createWorktreeCapacityStatfs,
  useInProcessWorktreeCapacityTransport,
} from "../worktrees/capacity.test-support.js";
import { captureWorktreeRunEndContext } from "../worktrees/run-end-lifecycle.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { prepareLocalSandboxWorkspace } from "./local-workspace.js";
import { acquireSandboxRuntimeUse, withSandboxRuntimePrune } from "./registry-lifecycle.js";
import { useSandboxRegistryState } from "./registry.test-support.js";

type Projection = Pick<
  ReturnType<typeof projectionOperations>,
  "reuse" | "prepare" | "initialTemplateInputs"
>;
const fixture = vi.hoisted(() => {
  const release = vi.fn();
  const owner: LocalWorkspaceOwner & Disposable = {
    agentId: "main",
    sessionKey: "agent:main:fixture",
    sessionId: "fixture-session",
    lifecycleRevision: null,
    assertCurrent: () => {},
    [Symbol.dispose]: release,
    worktree: {
      id: "fixture-worktree",
      name: "fixture",
      repoFingerprint: "fixture-repository",
      repoRoot: "/repository",
      path: "/managed/fixture",
      branch: "openclaw/fixture",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "agent:main:fixture",
      createdAt: 1,
      lastActiveAt: 1,
    },
  };
  return {
    owner,
    release,
    reuse: vi.fn<Projection["reuse"]>(),
    settled: vi.fn<() => Promise<string | undefined>>(),
    prepare: vi.fn<Projection["prepare"]>(),
  };
});

// mock-isolation: Exercise preparation selection without opening the projection state database.
vi.mock("../../gateway/worker-environments/local-workspace-projection.js", () => ({
  resolveLocalWorkspaceOwner: () => fixture.owner,
  withLocalWorkspacePreparation: (
    _owner: LocalWorkspaceOwner,
    _options: unknown,
    prepare: (beginCapture: () => void) => Promise<string>,
  ) => prepare(() => {}),
  reuseLocalWorkspaceProjection: () => fixture.reuse(),
  readSettledLocalWorkspaceProjection: () => fixture.settled(),
  hasUnsavedLocalWorkspaceChanges: async () => false,
  withLocalWorkspaceProjection: async <T>(
    _owner: LocalWorkspaceOwner,
    run: (state: Projection) => Promise<T>,
    options?: { signal?: AbortSignal },
  ) => {
    options?.signal?.throwIfAborted();
    return await run({
      reuse: fixture.reuse,
      prepare: fixture.prepare,
      initialTemplateInputs: async () => undefined,
    });
  },
}));
const warn = vi.hoisted(() => vi.fn());
// mock-isolation: Observe the warning without writing a log file.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({ ...actual.createSubsystemLogger(name), warn }),
  };
});
// mock-isolation: This timing fixture supplies a synthetic projection without state storage.
vi.mock("../../gateway/worker-environments/local-workspace-checkout.js", () => ({
  localWorkspaceProjectionPath: () => "/projection/fixture",
}));
afterEach(() => vi.clearAllMocks());
const roots = useSandboxRegistryState("sandbox-preparation-prune-");

it("protects managed preparation and retained cleanup from pruning", async () => {
  const remove = vi.fn(async () => {});
  const prune = () =>
    withSandboxRuntimePrune(
      { sessionKey: "synthetic-scope", workspaceDir: "/projection/fixture" },
      remove,
    );
  fixture.reuse.mockImplementation(async () => {
    await prune();
    expect(remove).not.toHaveBeenCalled();
    return "/projection/fixture";
  });
  const workspace = await prepareLocalSandboxWorkspace({
    cfg: {},
    agentId: fixture.owner.agentId,
    sessionKey: fixture.owner.sessionKey,
    sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
  });
  const releaseExec = workspace!.retain();
  await workspace!.protectRuntimeScope("synthetic-scope");
  workspace![Symbol.dispose]();
  const release = workspace!.retainCleanup();
  releaseExec();
  try {
    expect(() => workspace!.assertCurrent()).toThrow("released");
    const scan = vi.fn(async () => false);
    await expect(workspace!.probeCleanup(scan, new AbortController().signal)).resolves.toBe(false);
    await expect(
      workspace!.probeCleanup(scan, AbortSignal.abort(new Error("scan deadline"))),
    ).rejects.toThrow("scan deadline");
    expect(scan).toHaveBeenCalledOnce();
    await prune();
    await withSandboxRuntimePrune({ sessionKey: "synthetic-scope" }, remove);
    expect(remove).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await prune();
  expect(remove).toHaveBeenCalledOnce();
});

it("retires through the normal managed workspace and scope leases without self-deadlock", async () => {
  fixture.reuse.mockResolvedValue("/projection/fixture");
  using workspace = await prepareLocalSandboxWorkspace({
    cfg: {},
    agentId: fixture.owner.agentId,
    sessionKey: fixture.owner.sessionKey,
    sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
  });
  await workspace!.protectRuntimeScope("synthetic-scope");
  const remove = vi.fn(async (assertCurrent: () => void) => assertCurrent());
  await workspace!.retireUnusedRuntime(remove);
  expect(remove).toHaveBeenCalledOnce();
  using competing = await acquireSandboxRuntimeUse({ scopeKey: "synthetic-scope" });
  await workspace!.retireUnusedRuntime(remove);
  expect(await competing.retireUnused(remove)).toBe(false);
  expect(remove).toHaveBeenCalledOnce();
});

it("keeps a canceled workspace's retained execution lease until its owner releases", async () => {
  fixture.reuse.mockResolvedValue("/projection/fixture");
  const workspace = await prepareLocalSandboxWorkspace({
    cfg: {},
    agentId: fixture.owner.agentId,
    sessionKey: fixture.owner.sessionKey,
    sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
  });
  await workspace!.protectRuntimeScope("synthetic-scope");
  const release = workspace!.retain();
  workspace![Symbol.dispose]();
  using next = await acquireSandboxRuntimeUse({
    scopeKey: "synthetic-scope",
    workspaceDir: "/projection/fixture",
  });
  const remove = vi.fn(async () => {});
  try {
    expect(await next.retireUnused(remove)).toBe(false);
  } finally {
    release();
  }
  expect(await next.retireUnused(remove)).toBe(true);
  expect(remove).toHaveBeenCalledOnce();
});

it.each([
  { name: "an existing projection", existing: "/projection/fixture", acceleration: true },
  { name: "disabled acceleration", existing: undefined, acceleration: false },
])("reuses the projection without allocation for $name", async ({ existing, acceleration }) => {
  const mutate = vi.spyOn(allocation, "withWorktreeMutationLease");
  fixture.reuse.mockResolvedValue(existing);
  fixture.prepare.mockResolvedValue("/projection/fixture");
  const cfg: OpenClawConfig = { worktreeAcceleration: acceleration };
  using workspace = await prepareLocalSandboxWorkspace({
    cfg,
    agentId: fixture.owner.agentId,
    sessionKey: fixture.owner.sessionKey,
    workspaceDir: "/managed/fixture/src",
    sandbox: resolveSandboxConfigForAgent(cfg, fixture.owner.agentId),
  });
  expect(workspace).toMatchObject({
    workspaceDir: "/projection/fixture",
    workspaceCwd: path.join("/projection/fixture", "src"),
  });
  expect(mutate).not.toHaveBeenCalled();
});

it.for([false, true])(
  "releases checkout custody for disk contention and rechecks caller authority (revoke=%s)",
  async (revoke, { signal }) => {
    useInProcessWorktreeCapacityTransport();
    const GiB = 1024 ** 3;
    vi.spyOn(fs, "statfsSync").mockReturnValue(
      createWorktreeCapacityStatfs(fs.statfsSync(roots.root), 6 * GiB),
    );
    const reserved = createTestCheckpoint();
    const release = createDeferred();
    const waiting = createTestCheckpoint();
    const wait = allocation.waitForWorktreeCapacity;
    vi.spyOn(allocation, "waitForWorktreeCapacity").mockImplementation((...args) => {
      waiting.resolve();
      return wait(...args);
    });
    fixture.reuse.mockResolvedValue(undefined);
    fixture.prepare.mockImplementation(async (dependencies) => {
      if (!dependencies?.allocation) {
        throw new Error("Cold projection requires disk admission");
      }
      await dependencies.allocation.requireDiskSpace(
        [{ path: roots.root, bytes: GiB }],
        "projection",
      );
      return "/projection/fixture";
    });
    let revoked = false;
    const holder = allocation.withWorktreeMutationLease(
      { env: process.env, id: "disk-holder", signal },
      async (guard) => {
        await guard.requireDiskSpace([{ path: roots.root, bytes: 3 * GiB }], "holder", true);
        reserved.resolve();
        await release.promise;
      },
    );
    let preparing: ReturnType<typeof prepareLocalSandboxWorkspace> | undefined;
    try {
      await reserved.waitBefore(holder, "Disk reservation did not start", signal);
      preparing = prepareLocalSandboxWorkspace({
        cfg: {},
        agentId: fixture.owner.agentId,
        sessionKey: fixture.owner.sessionKey,
        sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
        signal,
        assertCurrent: () => {
          if (revoked) {
            throw new Error("Caller authority revoked");
          }
        },
      });
      await waiting.waitBefore(preparing, "Disk contention did not wait", signal);
      await withOpenClawStateLeaseAsync(
        {
          scope: WORKTREE_MUTATION_LEASE_SCOPE,
          key: fixture.owner.worktree.id,
          leaseMs: 60_000,
          waitMs: 0,
        },
        captureWorktreeRunEndContext(process.env),
        async () => {},
      );
      revoked = revoke;
      release.resolve();
      if (revoke) {
        await expect(preparing).rejects.toThrow("Caller authority revoked");
        expect(fixture.prepare).toHaveBeenCalledTimes(1);
      } else {
        expect((await preparing)?.workspaceDir).toBe("/projection/fixture");
        expect(fixture.prepare).toHaveBeenCalledTimes(2);
      }
    } finally {
      release.resolve();
      await Promise.allSettled([holder]);
      (await preparing?.catch(() => undefined))?.[Symbol.dispose]();
    }
  },
);

it("opens a settled projection before its check ends, and holds sandbox work until then", async () => {
  const check = createDeferred<string>();
  fixture.reuse.mockReturnValue(check.promise);
  fixture.settled.mockResolvedValue("/projection/fixture");
  const workspace = await prepareLocalSandboxWorkspace({
    cfg: {},
    agentId: fixture.owner.agentId,
    sessionKey: fixture.owner.sessionKey,
    sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
    checkReuseInBackground: true,
  });
  expect(workspace!.workspaceDir).toBe("/projection/fixture");
  const run = vi.fn(async () => "ran");
  const work = workspace!.provision(run);
  await new Promise(setImmediate);
  expect(run).not.toHaveBeenCalled();
  check.resolve("/projection/fixture");
  await expect(work).resolves.toBe("ran");
  workspace![Symbol.dispose]();
});

it("logs a failed background check, reports it to sandbox work and checks again next turn", async () => {
  fixture.reuse.mockRejectedValueOnce(new Error("workspace conflict"));
  fixture.settled.mockResolvedValue("/projection/fixture");
  const prepareTurn = () =>
    prepareLocalSandboxWorkspace({
      cfg: {},
      agentId: fixture.owner.agentId,
      sessionKey: fixture.owner.sessionKey,
      sandbox: resolveSandboxConfigForAgent({}, fixture.owner.agentId),
      checkReuseInBackground: true,
    });
  const run = vi.fn(async () => "ran");
  {
    using toolFree = await prepareTurn();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("workspace conflict")),
    );
    await expect(toolFree!.provision(run)).rejects.toThrow("workspace conflict");
    await expect(toolFree!.checkpoint()).rejects.toThrow("workspace conflict");
    expect(run).not.toHaveBeenCalled();
  }
  fixture.reuse.mockResolvedValue("/projection/fixture");
  using next = await prepareTurn();
  expect(await next!.provision(run)).toBe("ran");
  expect(fixture.reuse).toHaveBeenCalledTimes(2);
});
