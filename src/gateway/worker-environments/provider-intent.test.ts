import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requireGit } from "../../agents/worktrees/git.js";
import { createWorkerProviderIntent } from "./provider-intent.js";
import { nodeArtifacts, repository } from "./provider-lifecycle.test-support.js";
import * as support from "./service.test-support.js";

describe("prepared worker intent admission", () => {
  support.setupWorkerEnvironmentServiceSuite();

  async function fixture(setup = false) {
    const { root: projectPath } = await repository("project", {
      setup,
      disableSigning: true,
      content: "base\n",
    });
    const provider = support.createProvider({
      requiresNodeEnrollment: true,
      supportsProjectPreparation: () => true,
      resolvePreparationTarget: (_profile, machineClass = "small", platform = "linux") => ({
        machineClass,
        platform,
        arch: "amd64",
      }),
    });
    const prepareNodeArtifacts = vi.fn(async () => nodeArtifacts(["runtime-plugin"]));
    const owner = createWorkerProviderIntent({
      store: support.testState.store,
      getConfig: () => support.testState.config,
      projectNamespace: "gateway-test",
      providerFor: () => provider,
      prepareNodeArtifacts,
      resumeProvision: async (record) => record,
      isStopping: () => false,
      withLock: async (_environmentId, task) => task(),
    });
    const prepare = (options: Parameters<typeof owner.prepareIntent>[1] = {}) =>
      owner.prepareIntent("development", { projectPath, ...options });
    const create = (
      key: string,
      options: Parameters<typeof owner.createWithProfile>[2] = {},
      admitted?: Parameters<typeof owner.createWithProfile>[3],
    ) => owner.createWithProfile("development", key, { projectPath, ...options }, admitted);
    return { owner, provider, projectPath, prepareNodeArtifacts, prepare, create };
  }

  it("retains public source facts across callers and profiles until config publication", async () => {
    const f = await fixture();
    support.testState.config.agents = { entries: { main: {} } };
    const commit = "a".repeat(40);
    const tree = "b".repeat(40);
    const url = "https://github.com/acme/public-source.git";
    const fetches = vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      if (pathname.includes("/git/commits/")) {
        return Response.json({ sha: commit, tree: { sha: tree } });
      }
      if (pathname.includes("/git/trees/")) {
        return Response.json({ sha: tree, truncated: false, tree: [] });
      }
      return Response.json({ node_id: "R_public_source", clone_url: url, private: false });
    });
    vi.stubGlobal("fetch", fetches);
    try {
      const request = {
        repository: { agentId: "main", url, baseCommit: commit },
        readNativeCredential: async () => undefined,
      };
      let firstCallerActive = true;
      await f.owner.prepareIntent("development", {
        ...request,
        assertCurrent: () => {
          if (!firstCallerActive) {
            throw new Error("First caller closed");
          }
        },
      });
      firstCallerActive = false;
      fetches.mockClear();
      const reused = await f.owner.prepareIntent("development", request);
      expect(fetches.mock.calls.length).toBe(0);
      f.owner.assertPreparedIntentCurrent("development", reused);
      support.testState.config.cloudWorkers!.profiles!.other = structuredClone(
        support.testState.config.cloudWorkers!.profiles!.development!,
      );
      await f.owner.prepareIntent("other", request);
      expect(fetches).toHaveBeenCalled();
      fetches.mockClear();
      await f.owner.prepareIntent("development", request);
      expect(fetches.mock.calls.length).toBe(0);
      support.testState.config = structuredClone(support.testState.config);
      await f.owner.prepareIntent("development", request);
      expect(fetches).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("honors profile setup opt-out over an explicit preparation request", async () => {
    const f = await fixture(true);
    support.testState.config.cloudWorkers!.profiles!.development!.settings!.runSetupScript = false;
    const intent = await f.prepare({ runSetupScript: true });
    expect(intent.profileSnapshot.project).toMatchObject({
      preparation: { runSetupScript: false },
    });
  });

  it("keeps empty workspaces cold on providers with only setup commands", async () => {
    const f = await fixture();
    f.provider.supportsProjectPreparation = () => false;
    f.provider.runSetupCommand = async () => undefined;
    const intent = await f.owner.prepareIntent("development", { emptyWorkspace: true });
    expect(intent.profileSnapshot).not.toHaveProperty("project");
    expect(intent.profileSnapshot).not.toHaveProperty("runtimePreparation");
    expect(f.prepareNodeArtifacts).not.toHaveBeenCalled();
  });

  it("admits exact local source and OS without allocating, and retains reusable facts after caller abort", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const options = {
      machineClass: "large",
      os: "linux",
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
    };
    const intent = await f.prepare(options);
    expect(intent.profileSnapshot.project?.preparation?.target).toMatchObject({
      machineClass: "large",
      platform: "linux",
    });
    expect(support.testState.store.list()).toEqual([]);
    controller.abort();
    expect(() => f.owner.assertPreparedIntentCurrent("development", intent)).not.toThrow();
    await f.create("admitted-local", { ...options, signal: undefined }, intent);
    expect(support.testState.store.list()).toHaveLength(1);
  });

  it("replays a removed linked source through its canonical repository while rejecting other projects and commits", async () => {
    const f = await fixture();
    const linked = path.join(support.testState.root, "linked-source");
    await requireGit(f.projectPath, ["worktree", "add", "--detach", linked, "HEAD"]);
    await fs.writeFile(path.join(linked, "input.txt"), "session commit\n");
    await requireGit(linked, ["commit", "--quiet", "-am", "session"]);
    const options = { projectPath: linked };
    const admitted = await f.prepare(options);
    const stored = await f.create("linked-replay", options, admitted);
    await fs.writeFile(path.join(f.projectPath, "input.txt"), "new primary commit\n");
    await requireGit(f.projectPath, ["commit", "--quiet", "-am", "advance primary"]);
    const primaryCommit = await requireGit(f.projectPath, ["rev-parse", "HEAD"]);
    await requireGit(f.projectPath, ["worktree", "remove", linked]);

    const replayed = {
      environmentId: stored.environmentId,
      profileSnapshot: stored.profileSnapshot,
    };
    await expect(f.create("linked-replay")).resolves.toMatchObject(replayed);
    const nested = path.join(f.projectPath, "nested");
    await fs.mkdir(nested);
    await expect(f.create("linked-replay", { projectPath: nested })).resolves.toMatchObject(
      replayed,
    );
    expect((await f.prepare({ projectPath: nested })).profileSnapshot.project).toBeUndefined();

    const other = path.join(support.testState.root, "other-clone");
    await requireGit(support.testState.root, ["clone", "--no-hardlinks", f.projectPath, other]);
    await expect(f.create("linked-replay", { projectPath: other })).rejects.toThrow(
      "Idempotency key belongs to another project",
    );
    await expect(f.create("linked-replay", { projectCommit: primaryCommit })).rejects.toThrow(
      "Idempotency key belongs to another project preparation",
    );
    const changed = await f.prepare();
    await expect(f.create("linked-replay", {}, changed)).rejects.toThrow(
      "Idempotency key belongs to another project preparation",
    );
    expect(support.testState.store.get(stored.environmentId)?.profileSnapshot).toEqual(
      stored.profileSnapshot,
    );
  });

  it("requires setup authority for reserves while preserving explicit session setup admission", async () => {
    const f = await fixture(true);
    const ordinary = await f.prepare();
    expect(ordinary.profileSnapshot.project?.preparation).toBeUndefined();
    const authorized = await f.prepare({ setupAuthorized: true });
    const skipped = await f.prepare({ runSetupScript: false });
    const authorizedKey = authorized.profileSnapshot.project?.preparation?.key;
    const skippedKey = skipped.profileSnapshot.project?.preparation?.key;
    expect(authorizedKey).toBeDefined();
    expect(skippedKey).toBeDefined();
    expect(skippedKey).not.toBe(authorizedKey);
    await f.create("session-setup", { runSetupScript: true });
    expect(support.testState.store.list()[0]!.profileSnapshot).toMatchObject({
      project: { preparation: { key: authorizedKey } },
    });
  });
});
