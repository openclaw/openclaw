import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.entry.js";
import * as gitExec from "../../infra/git-exec.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import * as gitWorker from "../../infra/git-worker.js";
import { insertProjectRegistryInDatabase } from "../../projects/project-registry.kernel.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import * as stateLeases from "../../state/openclaw-state-lease.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../../update/store.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
import * as repositoryPaths from "./repository-paths.js";
import { ManagedWorktreeService } from "./service.js";
import * as sourceAccess from "./source-access.js";
import { admitWritableWorktreeSourcePaths, withOwnedWorktreeSource } from "./source-access.js";
import * as sourceOwner from "./source-owner.js";
import { registerAuthorizedHostWorktreeSource, withManagedWorktreeSource } from "./source-owner.js";
import { withWorktreeSourceRuntime } from "./source-runtime.js";
import { readWorktreeSource } from "./source-store.js";
import * as sourceTransport from "./source-transport.js";
import { resolveWorktreeTransportAuthority } from "./source-transport.js";

it("returns a branch snapshot before repository source admission completes", async ({ signal }) =>
  withOpenClawTestState({ label: "worktree-source-branch-snapshot" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    await registerAuthorizedHostWorktreeSource({ env: state.env, repoRoot, assertCurrent() {} });
    const entered = createDeferred();
    const release = createDeferred();
    const refreshed = createDeferred();
    const admit = sourceAccess.withOwnedWorktreeSource;
    using admission = vi
      .spyOn(sourceAccess, "withOwnedWorktreeSource")
      .mockImplementation(async (params, run) => {
        entered.resolve();
        await release.promise;
        return admit(params, run);
      });
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    try {
      const reply = service.listRepositoryBranches(repoRoot, {
        snapshot: true,
        onRefresh: refreshed.resolve,
      });
      await withinTest(entered.promise, signal);
      expect(await withinTest(reply, signal)).toEqual({ branches: [], refreshing: true });
      expect(await service.listRepositoryBranches(repoRoot, { snapshot: true })).toEqual({
        branches: [],
        refreshing: true,
      });
      expect(admission).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
    }
    await withinTest(refreshed.promise, signal);
    expect(
      (await service.listRepositoryBranches(repoRoot, { snapshot: true })).branches,
    ).toContainEqual({ name: "main", kind: "local" });
  }));

it("does not authorize host Git while discovering an unowned observed checkout", async ({
  signal,
}) =>
  withOpenClawTestState({ label: "worktree-source-observed" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "observed", "file.txt", "base\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const entered = createDeferred();
    using registration = vi.spyOn(sourceOwner, "registerAuthorizedHostWorktreeSource");
    using capture = vi
      .spyOn(sourceOwner, "withSessionWorktreeSource")
      .mockImplementation(async () => {
        entered.resolve();
        throw new Error("fixture capture boundary");
      });
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    expect(await service.resolveRepositoryIdentities([repoRoot])).toEqual([]);
    await withinTest(entered.promise, signal);
    expect(capture).toHaveBeenCalledTimes(1);
    await expect(service.listRepositoryBranches(repoRoot)).rejects.toThrow(
      "fixture capture boundary",
    );
    expect(capture).toHaveBeenCalledTimes(2);
    expect(registration).not.toHaveBeenCalled();
  }));

it("remembers operator transport settings before granting writable sandbox access", () =>
  withOpenClawTestState({ label: "worktree-source-transport" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const original = path.join(state.root, "original.git");
    const selected = path.join(state.root, "selected.git");
    await git(repoRoot, "remote", "add", "origin", original);
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    await git(repoRoot, "remote", "set-url", "origin", selected);
    await git(repoRoot, "remote", "add", "backup", "../backup.git");
    await git(repoRoot, "config", "url.https://example.invalid/.insteadOf", "work/");
    await git(repoRoot, "remote", "add", "alias", "work/repo.git");
    await git(repoRoot, "config", "core.sshCommand", "operator-owned-ssh");
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
    await git(repoRoot, "remote", "set-url", "origin", "/unmounted/private.git");
    await git(repoRoot, "config", "core.sshCommand", "guest-owned-ssh");
    const trusted = await resolveWorktreeTransportAuthority({
      env: state.env,
      originPath: repoRoot,
    });
    expect(trusted).toContainEqual(["remote.origin.url", selected]);
    expect(trusted).toContainEqual(["remote.backup.url", path.join(state.root, "backup.git")]);
    expect(trusted).toContainEqual(["remote.alias.url", "work/repo.git"]);
    expect(trusted).toContainEqual(["core.sshcommand", "operator-owned-ssh"]);
    expect(JSON.stringify(trusted)).not.toContain("guest-owned");
    expect((await readWorktreeSource(state.env, source.id))?.exposedAt).toEqual(expect.any(Number));
  }));

it("admits sources when host Git cannot report config locations with git var", () =>
  withOpenClawTestState({ label: "worktree-source-old-git" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const execute = gitExec.executeGitCommand;
    using commands = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation((cwd, args, options) =>
        execute(
          cwd,
          args.includes("var")
            ? args.map((arg) =>
                /^GIT_CONFIG_(?:SYSTEM|GLOBAL)$/u.test(arg)
                  ? "OPENCLAW_UNSUPPORTED_CONFIG_VARIABLE"
                  : arg,
              )
            : args,
          options,
        ),
      );
    const systemConfig = state.path("absent-system.gitconfig");
    await withEnvAsync({ GIT_CONFIG_SYSTEM: systemConfig }, async () => {
      const source = await registerAuthorizedHostWorktreeSource({
        env: state.env,
        repoRoot,
        assertCurrent() {},
      });
      expect(source.ownership).toBe("host");
      await expect(
        withOwnedWorktreeSource({ env: state.env, source }, async () => "admitted"),
      ).resolves.toBe("admitted");
    });
    await expect(fs.stat(systemConfig)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      commands.mock.calls.some(([, args]) => args.includes("--system") && args.includes("--edit")),
    ).toBe(true);
  }));

it("records exposure when a previously owned source has become unavailable", () =>
  withOpenClawTestState({ label: "worktree-source-missing" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const url = "https://example.invalid/approved.git";
    await git(repoRoot, "remote", "add", "origin", url);
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    await fs.rm(repoRoot, { recursive: true });
    await admitWritableWorktreeSourcePaths({
      env: state.env,
      paths: [path.join(state.root, "another-workspace")],
    });
    expect(await readWorktreeSource(state.env, source.id)).toMatchObject({
      exposedAt: expect.any(Number),
      trustedTransport: [],
    });
    expect(
      await resolveWorktreeTransportAuthority({ env: state.env, originPath: repoRoot }),
    ).toEqual([]);
  }));

it("preserves an operator's removal of every remote before first exposure", () =>
  withOpenClawTestState({ label: "worktree-source-empty-transport" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const url = "https://example.invalid/approved.git";
    await git(repoRoot, "remote", "add", "origin", url);
    await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    insertProjectRegistryInDatabase(openOpenClawStateDatabase({ env: state.env }).db, {
      displayName: "Approved project",
      repoRoot,
      originUrl: url,
      source: "registered",
    });
    await git(repoRoot, "remote", "remove", "origin");
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
    expect(
      await resolveWorktreeTransportAuthority({ env: state.env, originPath: repoRoot }),
    ).toEqual([]);
  }));

it("keeps a retained checkout's project authority after its session is rebound", () =>
  withOpenClawTestState({ label: "worktree-source-rebound-session" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const otherRoot = await initializeGitFixture(state.root, "other", "file.txt", "other\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    const ownerId = "agent:main:retained-source";
    const record = await service.create({
      repoRoot,
      name: "retained-source",
      baseRef: "main",
      ownerKind: "manual",
      runSetupScript: false,
    });
    const db = openOpenClawStateDatabase({ env: state.env }).db;
    const original = insertProjectRegistryInDatabase(db, {
      displayName: "Original project",
      repoRoot,
      source: "registered",
    });
    const other = insertProjectRegistryInDatabase(db, {
      displayName: "Other project",
      repoRoot: otherRoot,
      source: "registered",
    });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: ownerId, env: state.env },
      {
        sessionId: "rebound-source",
        updatedAt: Date.now(),
        projectId: other.id,
        worktree: { id: "another-checkout", branch: "main", repoRoot: otherRoot },
      },
    );
    db.prepare(
      "UPDATE worktrees SET source_id = NULL, owner_kind = 'session', owner_id = ? WHERE id = ?",
    ).run(ownerId, record.id);
    using authority = vi
      .spyOn(sourceTransport, "resolveWorktreeTransportAuthority")
      .mockImplementation(async () => {
        throw new Error("fixture transport authority");
      });
    await expect(
      withManagedWorktreeSource(
        {
          env: state.env,
          cfg,
          record: { ...record, source: undefined, ownerKind: "session", ownerId },
        },
        async () => {},
      ),
    ).rejects.toThrow("fixture transport authority");
    expect(authority).toHaveBeenCalledWith(
      expect.objectContaining({ originPath: repoRoot, projectId: original.id }),
    );
  }));

it("requires capture for legacy projects and configured workspaces without source evidence", () =>
  withOpenClawTestState({ label: "worktree-source-legacy-project" }, async (state) => {
    const projectRoot = await initializeGitFixture(state.root, "project", "file.txt", "project\n");
    const workspace = await initializeGitFixture(
      state.root,
      "workspace",
      "file.txt",
      "workspace\n",
    );
    insertProjectRegistryInDatabase(openOpenClawStateDatabase({ env: state.env }).db, {
      displayName: "Legacy project",
      repoRoot: projectRoot,
      source: "registered",
    });
    const cfg = { agents: { defaults: { workspace } } };
    using resolve = vi.spyOn(repositoryPaths, "resolveRepository");
    for (const repoRoot of [projectRoot, workspace]) {
      await expect(
        registerAuthorizedHostWorktreeSource({ env: state.env, cfg, repoRoot, assertCurrent() {} }),
      ).rejects.toThrow("sandbox capture");
    }
    expect(resolve).not.toHaveBeenCalled();
  }));

it("rejects a redirected registered project before native discovery or capture", () =>
  withOpenClawTestState({ label: "worktree-source-project-redirected" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "project", "file.txt", "base\n");
    const outside = await initializeGitFixture(state.root, "outside", "private.txt", "outside\n");
    const project = insertProjectRegistryInDatabase(
      openOpenClawStateDatabase({ env: state.env }).db,
      {
        displayName: "Legacy project",
        repoRoot,
        source: "registered",
      },
    );
    await fs.rename(repoRoot, `${repoRoot}-preserved`);
    await fs.symlink(outside, repoRoot, process.platform === "win32" ? "junction" : "dir");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    using resolve = vi.spyOn(repositoryPaths, "resolveRepository");
    const run = vi.fn(async () => {});
    await expect(
      sourceOwner.withProjectWorktreeSource(
        { env: state.env, cfg, project, assertCurrent() {} },
        run,
      ),
    ).rejects.toThrow("path was redirected");
    await expect(
      sourceOwner.withSessionWorktreeSource(
        {
          env: state.env,
          cfg,
          agentId: "main",
          sessionKey: "agent:main:project",
          projectId: project.id,
          repoRoot,
          assertCurrent() {},
        },
        run,
      ),
    ).rejects.toThrow("path was redirected");
    await expect(
      registerAuthorizedHostWorktreeSource({ env: state.env, cfg, repoRoot, assertCurrent() {} }),
    ).rejects.toThrow("path was redirected");
    await expect(
      new ManagedWorktreeService({
        env: state.env,
        getConfig: () => cfg,
      }).resolveRepositoryIdentity(repoRoot),
    ).rejects.toThrow("path was redirected");
    await expect(
      new ManagedWorktreeService({ env: state.env, getConfig: () => cfg }).listRepositoryBranches(
        repoRoot,
      ),
    ).rejects.toThrow("path was redirected");
    expect(run).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  }));

it("rejects redirected source paths at the capture runtime boundary", () =>
  withOpenClawTestState({ label: "worktree-source-runtime-redirected" }, async (state) => {
    const outside = await initializeGitFixture(state.root, "outside", "private.txt", "private\n");
    const selected = state.path("selected");
    await fs.symlink(outside, selected, process.platform === "win32" ? "junction" : "dir");
    const cfg = { worktreeAcceleration: false };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const run = vi.fn(async () => {});
    await expect(
      withWorktreeSourceRuntime(
        {
          env: state.env,
          cfg,
          agentId: "main",
          sessionKey: "agent:main:source-runtime",
          source: selected,
          temporaryRoot: state.root,
          signal: new AbortController().signal,
          assertCurrent() {},
        },
        run,
      ),
    ).rejects.toThrow("path was redirected");
    expect(run).not.toHaveBeenCalled();
  }));

it("readmits a queued branch refresh through its source owner", () =>
  withOpenClawTestState({ label: "worktree-source-branch-refresh" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    const operation = {
      type: "repository.branches" as const,
      input: { repoRoot, includeRepositoryStatus: true },
    };
    const worktreeSource = { env: state.env, source };
    expect((await runGitReadOperation(operation, { worktreeSource })).repositoryStatus).toBe("git");
    const initial = createDeferred();
    await withOwnedWorktreeSource(worktreeSource, () =>
      runGitReadOperation(operation, {
        snapshot: true,
        worktreeSource,
        onRefresh: initial.resolve,
      }),
    );
    await initial.promise;
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
    using reads = vi.spyOn(gitWorker, "runGitWorkerOperation");
    const refreshed = createDeferred();
    await runGitReadOperation(operation, {
      snapshot: true,
      refresh: true,
      worktreeSource,
      onRefresh: refreshed.resolve,
    });
    await refreshed.promise;
    expect(
      reads.mock.calls.filter(([request]) => request.type === "repository.branches"),
    ).toHaveLength(0);
  }));

it("keeps an allowed host workflow and retains exposure after sandbox removal", () =>
  withOpenClawTestState({ label: "worktree-source-owner" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    const record = await service.create({
      repoRoot,
      name: "allowed",
      baseRef: "HEAD",
      ownerKind: "manual",
      runSetupScript: false,
    });
    expect(await fs.readFile(path.join(record.path, "file.txt"), "utf8")).toBe("base\n");
    expect(record.source?.ownership).toBe("host");
    await expect
      .poll(() => service.resolveRepositoryIdentities([repoRoot, record.path]))
      .toEqual([
        expect.objectContaining({ fingerprint: record.repoFingerprint }),
        expect.objectContaining({ fingerprint: record.repoFingerprint }),
      ]);
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [record.path] });
    expect((await readWorktreeSource(state.env, record.source!.id))?.exposedAt).toEqual(
      expect.any(Number),
    );
    await expect(
      registerAuthorizedHostWorktreeSource({ env: state.env, repoRoot, assertCurrent() {} }),
    ).rejects.toThrow(/capture.*sandbox|sandbox capture/iu);
    await expect(
      withOwnedWorktreeSource({ env: state.env, source: record.source! }, async () => {}),
    ).rejects.toThrow("sandbox capture");
    const target = path.join("releases", "source-test", "openclaw");
    await fs.mkdir(path.join(resolvePrefix(state.env), target), { recursive: true });
    const trial = await createTrialPending(
      { runId: "source-test", target, previous: state.root, version: "2026.12.10" },
      resolvePrefix(state.env),
    );
    await writeTrial({ ...trial, phase: "trial" }, resolvePrefix(state.env));
    const pointer = await fs.readFile(path.join(record.path, ".git"));
    await expect(service.resolveRepositoryIdentity(repoRoot)).rejects.toThrow(
      "update is still starting",
    );
    await expect(service.resolveRepositoryIdentities([record.path])).resolves.toEqual([]);
    await expect(service.listRepositoryBranches(repoRoot)).rejects.toThrow(
      "update is still starting",
    );
    await expect(
      withManagedWorktreeSource({ env: state.env, cfg, record }, async () => {}),
    ).rejects.toThrow("update is still starting");
    expect(await fs.readFile(path.join(record.path, ".git"))).toEqual(pointer);
    expect(await fs.readFile(path.join(record.path, "file.txt"), "utf8")).toBe("base\n");
  }));

it("admits linked metadata before opening it with host Git", () =>
  withOpenClawTestState({ label: "worktree-source-linked" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const linked = state.path("linked");
    await git(repoRoot, "worktree", "add", "--detach", linked, "HEAD");
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
    using resolve = vi.spyOn(repositoryPaths, "resolveRepository");
    await expect(
      registerAuthorizedHostWorktreeSource({
        env: state.env,
        repoRoot: linked,
        assertCurrent() {},
      }),
    ).rejects.toThrow(/capture.*sandbox|sandbox capture/iu);
    expect(resolve).not.toHaveBeenCalled();
  }));

it.each(["", "pack"])("records exposure within alternate object storage (%s)", (child) =>
  withOpenClawTestState({ label: "worktree-source-alternate" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const alternate = await initializeGitFixture(state.root, "alternate", "other.txt", "other\n");
    await fs.writeFile(
      path.join(repoRoot, ".git", "objects", "info", "alternates"),
      `${path.join(alternate, ".git", "objects")}\n`,
    );
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    const exposed = path.join(alternate, ".git", "objects", child);
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [exposed] });
    expect((await readWorktreeSource(state.env, source.id))?.exposedAt).toEqual(expect.any(Number));
    await expect(
      withOwnedWorktreeSource({ env: state.env, source }, async () => {}),
    ).rejects.toThrow("sandbox capture");
    const newcomer = await initializeGitFixture(state.root, "newcomer", "new.txt", "new\n");
    await fs.writeFile(
      path.join(newcomer, ".git", "objects", "info", "alternates"),
      `${path.join(alternate, ".git", "objects")}\n`,
    );
    using resolve = vi.spyOn(repositoryPaths, "resolveRepository");
    await expect(
      registerAuthorizedHostWorktreeSource({
        env: state.env,
        repoRoot: newcomer,
        assertCurrent() {},
      }),
    ).rejects.toThrow("sandbox capture");
    expect(resolve).not.toHaveBeenCalled();
  }),
);

it.each(["include.path", "includeIf.onbranch:never-active.path"])(
  "records exposure through external Git config (%s)",
  (key) =>
    withOpenClawTestState({ label: "worktree-source-config" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const configDirectory = state.path("external-config");
      await fs.mkdir(configDirectory);
      const included = path.join(configDirectory, "included");
      await fs.writeFile(included, "[core]\n\tsshCommand = true\n");
      await git(repoRoot, "config", key, included);
      const source = await registerAuthorizedHostWorktreeSource({
        env: state.env,
        repoRoot,
        assertCurrent() {},
      });
      await admitWritableWorktreeSourcePaths({ env: state.env, paths: [configDirectory] });
      expect((await readWorktreeSource(state.env, source.id))?.exposedAt).toEqual(
        expect.any(Number),
      );
      const newcomer = await initializeGitFixture(state.root, "newcomer", "new.txt", "new\n");
      await git(newcomer, "config", key, included);
      using resolve = vi.spyOn(repositoryPaths, "resolveRepository");
      await expect(
        registerAuthorizedHostWorktreeSource({
          env: state.env,
          repoRoot: newcomer,
          assertCurrent() {},
        }),
      ).rejects.toThrow("sandbox capture");
      expect(resolve).not.toHaveBeenCalled();
    }),
);

it.each(["include", "alternates"] as const)(
  "readmits Git dependencies added after a writable mount: %s",
  (kind) =>
    withOpenClawTestState({ label: "worktree-source-late-dependency" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const source = await registerAuthorizedHostWorktreeSource({
        env: state.env,
        repoRoot,
        assertCurrent() {},
      });
      const exposed = await initializeGitFixture(state.root, "exposed", "file.txt", "guest\n");
      await admitWritableWorktreeSourcePaths({ env: state.env, paths: [exposed] });
      expect((await readWorktreeSource(state.env, source.id))?.exposedAt).toBeUndefined();
      if (kind === "include") {
        const config = path.join(exposed, "guest.config");
        await fs.writeFile(config, "[core]\n\tsshCommand = guest-owned-ssh\n");
        await git(repoRoot, "config", "include.path", config);
      } else {
        await fs.mkdir(path.join(repoRoot, ".git", "objects", "info"), { recursive: true });
        await fs.writeFile(
          path.join(repoRoot, ".git", "objects", "info", "alternates"),
          path.join(exposed, ".git", "objects") + "\n",
        );
      }
      const admitted = vi.fn(async () => {});
      await expect(withOwnedWorktreeSource({ env: state.env, source }, admitted)).rejects.toThrow(
        "depends on exposed or unavailable storage",
      );
      expect(admitted).not.toHaveBeenCalled();
      expect((await readWorktreeSource(state.env, source.id))?.exposedAt).toEqual(
        expect.any(Number),
      );
    }),
);

it("refuses to migrate a checkout redirected outside its registered location", () =>
  withOpenClawTestState({ label: "worktree-source-redirected" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    const record = await service.create({
      repoRoot,
      name: "redirected",
      baseRef: "HEAD",
      ownerKind: "manual",
      runSetupScript: false,
    });
    const outside = state.path("outside");
    await git(repoRoot, "worktree", "add", "--detach", outside, "HEAD");
    const pointer = await fs.readFile(path.join(outside, ".git"));
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [path.dirname(record.path)] });
    const preserved = `${record.path}-preserved`;
    await fs.rename(record.path, preserved);
    await fs.symlink(outside, record.path, process.platform === "win32" ? "junction" : "dir");
    await expect(
      withManagedWorktreeSource({ env: state.env, cfg, record }, async () => {}),
    ).rejects.toThrow("path was redirected");
    expect(await fs.readFile(path.join(outside, ".git"))).toEqual(pointer);
    expect(await fs.readFile(path.join(preserved, "file.txt"), "utf8")).toBe("base\n");
  }));

it("refuses to capture a legacy source redirected outside its registered location", () =>
  withOpenClawTestState({ label: "worktree-source-origin-redirected" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    const record = await service.create({
      repoRoot,
      name: "redirected-source",
      baseRef: "HEAD",
      ownerKind: "manual",
      runSetupScript: false,
    });
    const outside = await initializeGitFixture(state.root, "outside", "private.txt", "outside\n");
    await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
    await fs.rm(record.path, { recursive: true });
    await fs.rename(repoRoot, `${repoRoot}-preserved`);
    await fs.symlink(outside, repoRoot, process.platform === "win32" ? "junction" : "dir");
    const admitted = vi.fn(async () => {});
    await expect(
      withManagedWorktreeSource({ env: state.env, cfg, record }, admitted),
    ).rejects.toThrow("source path was redirected");
    expect(admitted).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(outside, "private.txt"), "utf8")).toBe("outside\n");
  }));

it("drains existing readers for every overlapping writable admission", async ({ signal }) =>
  withOpenClawTestState({ label: "worktree-source-drain" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot,
      assertCurrent() {},
    });
    const entered = createDeferred();
    const release = createDeferred();
    const draining = [createDeferred(), createDeferred()];
    const acquire = stateLeases.withOpenClawStateLeaseAsync;
    let drains = 0;
    using leases = vi
      .spyOn(stateLeases, "withOpenClawStateLeaseAsync")
      .mockImplementation((options, context, run) => {
        if (options.operationLabel === "worktrees.source-exposure-drain") {
          draining[drains++]?.resolve();
        }
        return acquire(options, context, run);
      });
    const reader = withOwnedWorktreeSource({ env: state.env, source }, async () => {
      entered.resolve();
      await release.promise;
    });
    const admissions: Promise<void>[] = [];
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, reader, "source reader did not start"),
        signal,
      );
      admissions.push(admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] }));
      await withinTest(
        awaitGateBeforeSettlement(
          draining[0]!.promise,
          admissions[0]!,
          "first writer skipped the drain",
        ),
        signal,
      );
      admissions.push(admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] }));
      await withinTest(
        awaitGateBeforeSettlement(
          draining[1]!.promise,
          admissions[1]!,
          "second writer skipped the drain",
        ),
        signal,
      );
      expect(leases).toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([reader, ...admissions]);
    }
  }));

it("refuses to reuse an owner's checkout for a different repository", () =>
  withOpenClawTestState({ label: "worktree-source-owner-reuse" }, async (state) => {
    const repoRoot = await initializeGitFixture(state.root, "first", "file.txt", "first\n");
    const other = await initializeGitFixture(state.root, "second", "file.txt", "second\n");
    const cfg = { worktreeAcceleration: false };
    setRuntimeConfigSnapshot(cfg);
    const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
    const request = {
      name: "owned",
      baseRef: "HEAD",
      ownerKind: "workboard" as const,
      ownerId: "fixture-owner",
      runSetupScript: false,
    };
    const record = await service.create({ ...request, repoRoot });
    expect((await service.create({ ...request, repoRoot })).id).toBe(record.id);
    await expect(service.create({ ...request, repoRoot: other })).rejects.toThrow(
      "already bound to another repository",
    );
    expect(await fs.readFile(path.join(record.path, "file.txt"), "utf8")).toBe("first\n");
  }));
