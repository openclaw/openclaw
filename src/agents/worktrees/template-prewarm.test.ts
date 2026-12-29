import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createDeferred,
  awaitGateBeforeSettlement,
  withinTest,
} from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareSessionWorktree } from "../../gateway/session-worktree-preparation.js";
import { prewarmLocalWorkspaceTemplates } from "../../gateway/worker-environments/local-workspace-prewarm.js";
import { withDiagnosticsTimelineObserver } from "../../infra/diagnostics-timeline.js";
import * as gitExec from "../../infra/git-exec.js";
import * as processExec from "../../process/exec.js";
import { runWithGatewayRootWorkAdmissionForTest } from "../../process/gateway-work-admission.test-helpers.js";
import { resolveSandboxConfigForAgent } from "../sandbox/config.js";
import { DOCKER_SANDBOX_ENGINE } from "../sandbox/container-engine.js";
import * as dependencies from "../sandbox/dependency-template.js";
import { prepareLocalSandboxWorkspace } from "../sandbox/local-workspace.js";
import { observeWorktreeBase, resolveWorktreeBase } from "./base-ref.js";
import * as capacity from "./capacity.js";
import * as materialize from "./checkout-materialize.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import { createCopyWorktreeBackend } from "./filesystem-backend.test-support.js";
import { withWorktreePreparationTiming } from "./preparation-timing.js";
import { RECENT_TEMPLATE_MAX_AGE_MS, recentWorktreeTemplates } from "./run-end-lifecycle.js";
import { ManagedWorktreeService, managedWorktrees } from "./service.js";
import { git, useManagedWorktreeTestRepository } from "./service.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";
import { retainWorktreeTemplate } from "./template-cache.js";
import * as registry from "./template-registry-async.js";

// mock-isolation: real Git, state, leases and scheduling; portable filesystem clone backend.
vi.mock("./filesystem-backend.js", () => ({ detectWorktreeFilesystemBackend: vi.fn() }));
const initializeRepository = useManagedWorktreeTestRepository();
const roots = useWorktreeStateRoots();

async function fixture() {
  const root = roots.make("openclaw-template-prewarm-");
  const repo = await initializeRepository(root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  await fs.mkdir(path.join(root, "state"), { recursive: true });
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
  await git(repo, "config", "maintenance.auto", "false");
  await git(repo, "config", "gc.auto", "0");
  const config: OpenClawConfig = {};
  setRuntimeConfigSnapshot(config, config);
  const backend = createCopyWorktreeBackend();
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
  const service = new ManagedWorktreeService({ getConfig: () => config });
  // Stands in for Gateway maintenance, the background refresh owner.
  const refresh = vi.fn();
  onTestFinished(service.onTemplateUsed(refresh));
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const advance = async (contents: string) => {
    await fs.writeFile(path.join(repo, "README.md"), contents);
    await git(repo, "commit", "-am", contents);
    await git(repo, "push", "origin", "main");
    now += 31_000;
    return git(repo, "rev-parse", "HEAD");
  };
  const pass = (defer = false) =>
    prewarmLocalWorkspaceTemplates({
      getConfig: () => config,
      signal: new AbortController().signal,
      shouldDefer: async () => defer,
    });
  const create = (name: string) => service.create({ repoRoot: repo, name });
  return {
    root,
    repo,
    backend,
    service,
    refresh,
    config,
    advance,
    pass,
    create,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

async function advanceLocal(repo: string, contents: string) {
  await fs.writeFile(path.join(repo, "README.md"), contents);
  await git(repo, "commit", "-am", contents);
  return await git(repo, "rev-parse", "HEAD");
}

const observingPass = (f: Awaited<ReturnType<typeof fixture>>) =>
  prewarmLocalWorkspaceTemplates({
    getConfig: () => f.config,
    signal: new AbortController().signal,
    shouldDefer: async () => {
      await resolveWorktreeBase(f.repo);
      return false;
    },
  });

const sourceTemplates = async () =>
  (await registry.listTemplatesAsync(process.env)).filter(
    (row) => !row.cacheKey.startsWith("warm:") && !row.backend.startsWith("sandbox-"),
  );

function gateTemplateAdvance() {
  const entered = createDeferred();
  const release = createDeferred();
  const retain = registry.retainTemplateReaderAsync;
  vi.spyOn(registry, "retainTemplateReaderAsync").mockImplementation(async (...args) => {
    const result = await retain(...args);
    if (result && "unpublish" in args[1] && args[1].unpublish) {
      entered.resolve();
      await release.promise;
    }
    return result;
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

async function sandboxFixture() {
  const f = await fixture();
  f.config.agents = {
    defaults: { sandbox: { mode: "all" } },
    entries: { main: { workspace: f.repo } },
  };
  await fs.writeFile(path.join(f.repo, "package.json"), '{"name":"fixture","private":true}\n');
  await fs.writeFile(path.join(f.repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await fs.writeFile(path.join(f.repo, ".gitignore"), "node_modules/\n");
  await git(f.repo, "add", ".");
  await git(f.repo, "commit", "-m", "sandbox dependency inputs");
  await git(f.repo, "push", "origin", "main");
  const sandbox = resolveSandboxConfigForAgent(f.config, "main");
  vi.spyOn(dependencies, "resolveSandboxDependencyTemplateIdentity").mockResolvedValue({
    key: "synthetic-guest-image",
    image: "synthetic-image",
    docker: sandbox.docker,
    engine: DOCKER_SANDBOX_ENGINE,
  });
  const install = vi
    .spyOn(dependencies, "prepareSandboxDependencyTemplate")
    .mockImplementation(async ({ directory }) => {
      await fs.mkdir(path.join(directory, "node_modules"), { recursive: true });
      await fs.writeFile(
        path.join(directory, "node_modules/.modules.yaml"),
        'virtualStoreDir: ".pnpm"\n',
      );
      await fs.writeFile(
        path.join(directory, "node_modules/source-derived.txt"),
        await fs.readFile(path.join(directory, "README.md")),
      );
      return { installed: true };
    });
  const create = async (name: string) => {
    const sessionKey = `agent:main:prewarm-${name}`;
    const worktree = await f.service.create({
      repoRoot: f.repo,
      name,
      ownerKind: "session",
      ownerId: sessionKey,
      provisionIgnoredFiles: false,
    });
    await replaceSessionEntry(
      { agentId: "main", sessionKey },
      {
        sessionId: name,
        updatedAt: Date.now(),
        worktree: { id: worktree.id, branch: worktree.branch, repoRoot: worktree.repoRoot },
      },
    );
    return { sessionKey, workspaceDir: worktree.path };
  };
  const send = (session: Awaited<ReturnType<typeof create>>) =>
    withWorktreePreparationTiming("sandbox", () =>
      prepareLocalSandboxWorkspace({ cfg: f.config, agentId: "main", sandbox, ...session }),
    );
  return { ...f, createSession: create, send, install };
}

it("retires a template whose in-place advance is aborted instead of leaving it preparing", async () => {
  const f = await fixture();
  await f.create("first");
  const [template] = await sourceTemplates();
  await f.advance("ahead\n");
  const controller = new AbortController();
  vi.spyOn(materialize, "advanceManagedWorktreeCheckout").mockImplementationOnce(async () => {
    controller.abort(new Error("synthetic idle deferral"));
    throw controller.signal.reason;
  });

  await prewarmLocalWorkspaceTemplates({
    getConfig: () => f.config,
    signal: controller.signal,
    shouldDefer: async () => false,
  }).catch(() => undefined);

  expect(await sourceTemplates()).toEqual([]);
  await expect(fs.access(template!.path)).rejects.toMatchObject({ code: "ENOENT" });
  const next = await f.create("after-abort");
  expect(await git(next.path, "status", "--porcelain")).toBe("");
});

it("checks out the first chat directly and reuses the independent background template", async () => {
  const f = await fixture();
  await runWithGatewayRootWorkAdmissionForTest(async () => {
    const first = await f.service.create({
      repoRoot: f.repo,
      ownerKind: "session",
      ownerId: "agent:main:project-first",
      onPromptReady: async () => {},
    });
    await f.pass();
    expect(await sourceTemplates()).toHaveLength(0);
    await fs.writeFile(path.join(first.path, "README.md"), "private edit");
    expect(f.refresh).not.toHaveBeenCalled();
  });
  expect(f.refresh).toHaveBeenCalledWith(f.repo);
  await f.pass();
  const [template] = await sourceTemplates();
  expect(await fs.readFile(path.join(template!.path, "README.md"), "utf8")).toBe("base\n");
  const tip = await advanceLocal(f.repo, "ahead\n");
  await git(f.repo, "push", "origin", "main");
  const clones = vi.mocked(f.backend.cloneTemplate).mock.calls.length;

  const second = await f.create("second");

  expect(await git(second.path, "rev-parse", "HEAD")).toBe(tip);
  expect(await fs.readFile(path.join(second.path, "README.md"), "utf8")).toBe("ahead\n");
  expect(await git(template!.path, "rev-parse", "HEAD")).toBe(template!.sourceCommit);
  expect(await git(second.path, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe(
    "refs/remotes/origin/main",
  );
  expect(await git(second.path, "status", "--porcelain")).toBe("");
  expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - clones).toBe(1);
  expect(f.backend.createTemplate).toHaveBeenCalledOnce();

  await f.pass();
  expect(await git(template!.path, "rev-parse", "HEAD")).toBe(tip);
});

it("does not schedule background builds when the first chat uses a filter", async () => {
  const f = await fixture();
  await git(f.repo, "config", "filter.lfs.required", "false");
  await fs.writeFile(path.join(f.repo, ".gitattributes"), "*.md filter=lfs\n");
  await git(f.repo, "add", ".gitattributes");
  await f.advance("filtered\n");
  const prewarm = vi.spyOn(managedWorktrees, "prewarm");
  await f.service.create({
    repoRoot: f.repo,
    ownerKind: "session",
    ownerId: "agent:main:filtered",
    onPromptReady: async () => {},
  });
  await f.pass();
  await f.pass();
  expect(prewarm).not.toHaveBeenCalled();
  expect(recentWorktreeTemplates(process.env).size).toBe(0);
});

it("keeps sandbox dependencies ready when a filter stops ordinary snapshots", async () => {
  const f = await sandboxFixture();
  await f.createSession("sandbox");
  await git(f.repo, "config", "filter.lfs.required", "false");
  await f.create("seed");
  expect(await sourceTemplates()).toHaveLength(2);
  await fs.writeFile(path.join(f.repo, ".gitattributes"), "*.md filter=lfs\n");
  await git(f.repo, "add", ".gitattributes");
  const tip = await f.advance("filtered\n");
  const prewarm = vi.spyOn(managedWorktrees, "prewarm");
  await f.pass();
  expect(f.install).toHaveBeenCalledOnce();
  await f.pass();
  expect(prewarm.mock.calls.map(([request]) => request.sourceOnly)).toEqual([true]);
  const next = await f.create("filtered");
  expect(await git(next.path, "rev-parse", "HEAD")).toBe(tip);
});

it("prewarms the current local sandbox base from recent source templates after restart", async () => {
  const f = await sandboxFixture();
  await git(f.repo, "remote", "remove", "origin");
  await f.createSession("previous");
  const recipes = recentWorktreeTemplates(process.env);
  expect(recipes.size).toBe(1);
  recipes.clear();
  await fs.writeFile(path.join(f.repo, ".gitattributes"), "*.md text eol=lf\n");
  await git(f.repo, "add", ".gitattributes");
  const tip = await advanceLocal(f.repo, "new default\n");

  await f.pass();
  const template = (await registry.listTemplatesAsync(process.env)).find(
    (row) => row.backend.startsWith("sandbox-") && row.status === "ready",
  );
  expect(template?.sourceCommit).toBe(tip);
  expect(f.install).toHaveBeenCalledOnce();
  using next = await f.send(await f.createSession("next"));
  expect(await git(next!.workspaceDir, "rev-parse", "HEAD")).toBe(tip);
  expect(
    await fs.readFile(path.join(next!.workspaceDir, "node_modules/source-derived.txt"), "utf8"),
  ).toBe("new default\n");
  expect(f.install).toHaveBeenCalledOnce();
});

it("uses a push from another clone before background refresh advances the template", async () => {
  const f = await fixture();
  await f.create("first");
  // Another clone pushes, so this repository's origin/main still matches the template.
  const other = path.join(f.root, "other");
  await git(f.root, "clone", "--quiet", await git(f.repo, "remote", "get-url", "origin"), other);
  await git(other, "config", "user.name", "OpenClaw Test");
  await git(other, "config", "user.email", "openclaw-test@example.invalid");
  const tip = await advanceLocal(other, "ahead\n");
  await git(other, "push", "origin", "main");
  f.tick(31_000);

  const next = await f.create("after-push");

  expect(await git(next.path, "rev-parse", "HEAD")).toBe(tip);
});

it("does not start a default create at a template built from another branch", async () => {
  const f = await fixture();
  const main = await git(f.repo, "rev-parse", "HEAD");
  await git(f.repo, "checkout", "-b", "feature");
  const feature = await advanceLocal(f.repo, "feature\n");
  await git(f.repo, "push", "origin", "feature");
  await git(f.repo, "checkout", "main");
  await f.service.create({ repoRoot: f.repo, name: "seed", baseRef: "origin/feature" });
  expect((await sourceTemplates()).map((row) => row.sourceCommit)).toEqual([feature]);

  const next = await f.create("default");

  expect(await git(next.path, "rev-parse", "HEAD")).toBe(main);
  expect(await git(next.path, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe(
    "refs/remotes/origin/main",
  );
});

it("starts an explicit default-branch request at its tip, not a stale template", async () => {
  const f = await fixture();
  const first = await f.create("first");
  const pinned = await git(first.path, "rev-parse", "HEAD");
  const tip = await f.advance("ahead\n");

  const next = await f.service.create({
    repoRoot: f.repo,
    name: "explicit",
    baseRef: "origin/main",
  });

  expect(await git(next.path, "rev-parse", "HEAD")).toBe(tip);
  await f.service.create({ repoRoot: f.repo, name: "pinned", baseRef: pinned });
  await f.pass();
  expect((await sourceTemplates()).map((row) => row.sourceCommit)).toEqual([tip]);
});

it("estimates the full checkout before admitting it when the template clone fails", async () => {
  const f = await fixture();
  await f.create("first");
  const [template] = await sourceTemplates();
  vi.mocked(f.backend.cloneTemplate).mockRejectedValueOnce(new Error("snapshot unavailable"));
  const estimate = vi.spyOn(capacity, "estimateWorktreeGitBytes");

  const next = await f.create("fallback");

  expect(estimate.mock.calls.map(([, commit]) => commit)).toEqual([template!.sourceCommit]);
  expect(await git(next.path, "status", "--porcelain")).toBe("");
});

it.each(["snapshot error", "template files removed", "row removed by cleanup"])(
  "falls back to a plain Git checkout when the ready template cannot be used (%s)",
  async (failure) => {
    const f = await fixture();
    await f.create("first");
    const [template] = await sourceTemplates();
    if (failure === "snapshot error") {
      vi.mocked(f.backend.cloneTemplate).mockRejectedValueOnce(new Error("snapshot unavailable"));
    } else if (failure === "template files removed") {
      await fs.rm(template!.path, { recursive: true, force: true });
    } else {
      // Cleanup retires the row between the create's lookup and its reader claim.
      vi.spyOn(registry, "retainTemplateReaderAsync").mockResolvedValueOnce(undefined);
    }

    const next = await f.create("fallback");

    expect(await git(next.path, "rev-parse", "HEAD")).toBe(template!.sourceCommit);
    expect(await git(next.path, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(next.path, "README.md"), "utf8")).toBe("base\n");
  },
);

async function treeSnapshot(root: string) {
  const entries: string[] = [];
  const walk = async (relative: string) => {
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      if (name === ".git" || name === "node_modules") {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(name);
        continue;
      }
      const absolute = path.join(root, name);
      const stat = await fs.lstat(absolute);
      const body = entry.isSymbolicLink()
        ? `link:${await fs.readlink(absolute)}`
        : (await fs.readFile(absolute)).toString("base64");
      entries.push(`${name} ${stat.mode & 0o111 ? "x" : "-"} ${body}`);
    }
  };
  await walk("");
  return entries.toSorted();
}

it("clones a stale sandbox template into the exact tree of the session commit", async () => {
  const f = await sandboxFixture();
  {
    using _ = await f.send(await f.createSession("a"));
  }
  await f.pass();
  await f.pass();
  const session = await f.createSession("b");
  const workspace = session.workspaceDir;
  await fs.writeFile(path.join(workspace, "README.md"), "changed\r\nlines\n");
  await fs.rm(path.join(workspace, ".gitignore"));
  await fs.writeFile(path.join(workspace, "tool.sh"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
  await fs.mkdir(path.join(workspace, "nested/deeper"), { recursive: true });
  await fs.writeFile(path.join(workspace, "nested/deeper/file.txt"), "nested\n");
  await fs.symlink("nested/deeper/file.txt", path.join(workspace, "link.txt"));
  await git(workspace, "add", "-A");
  await git(workspace, "commit", "-m", "session changes");
  const target = await git(workspace, "rev-parse", "HEAD");
  const stale = (await registry.listTemplatesAsync(process.env)).filter(
    (row) => row.backend.startsWith("sandbox-") && row.status === "ready",
  );
  expect(stale.length).toBeGreaterThan(0);
  expect(stale.map((row) => row.sourceCommit)).not.toContain(target);
  const clone = vi.mocked(f.backend.cloneTemplate);
  clone.mockClear();

  using prepared = await f.send(session);

  expect(clone).toHaveBeenCalledOnce();
  const fresh = path.join(f.root, "fresh-checkout");
  await git(f.repo, "worktree", "add", "--detach", fresh, target);
  expect(await treeSnapshot(prepared!.workspaceDir)).toEqual(await treeSnapshot(fresh));
});

it("clones a ready sandbox template when the session changed a dependency input", async () => {
  const f = await sandboxFixture();
  {
    using _ = await f.send(await f.createSession("a"));
  }
  await f.pass();
  await f.pass();
  const session = await f.createSession("b");
  await fs.mkdir(path.join(session.workspaceDir, "extra"));
  await fs.writeFile(path.join(session.workspaceDir, "extra/package.json"), "{}\n");
  const clone = vi.mocked(f.backend.cloneTemplate);
  clone.mockClear();
  f.install.mockClear();

  using prepared = await f.send(session);

  expect(prepared).toBeDefined();
  expect(clone).toHaveBeenCalledOnce();
  expect(f.install).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(prepared!.workspaceDir, "extra/package.json"), "utf8")).toBe(
    "{}\n",
  );
});

it("does not clone a sandbox template across a .gitattributes change", async () => {
  const f = await sandboxFixture();
  {
    using _ = await f.send(await f.createSession("a"));
  }
  await f.pass();
  await f.pass();
  const session = await f.createSession("b");
  await fs.writeFile(path.join(session.workspaceDir, ".gitattributes"), "*.md text eol=crlf\n");
  await git(session.workspaceDir, "add", ".gitattributes");
  await git(session.workspaceDir, "commit", "-m", "line endings");
  const clone = vi.mocked(f.backend.cloneTemplate);
  clone.mockClear();

  using prepared = await f.send(session);

  expect(prepared).toBeDefined();
  expect(clone).not.toHaveBeenCalled();
});

it.each([false, true])(
  "prepares the advanced default before the next create (sandbox source=%s)",
  async (sourceOnly) => {
    const f = await fixture();
    await f.service.create({ repoRoot: f.repo, name: "first", provisionIgnoredFiles: !sourceOnly });
    const next = await f.advance("advanced\n");
    await f.pass();
    const template = (await sourceTemplates())[0]!.path;
    expect(await git(template, "rev-parse", "HEAD")).toBe(next);
    await fs.utimes(path.join(template, "README.md"), 1, 1);
    const index = path.resolve(template, await git(template, "rev-parse", "--git-path", "index"));
    const indexBefore = await fs.readFile(index);
    const indexStatBefore = await fs.stat(index);
    const before = vi.mocked(f.backend.cloneTemplate).mock.calls.length;
    const commands = vi.spyOn(gitExec, "executeGitCommand");
    const second = await f.service.create({
      repoRoot: f.repo,
      name: "second",
      provisionIgnoredFiles: !sourceOnly,
    });
    expect(await git(second.path, "rev-parse", "HEAD")).toBe(next);
    expect(await fs.readFile(path.join(second.path, "README.md"), "utf8")).toBe("advanced\n");
    expect(await git(second.path, "status", "--porcelain")).toBe("");
    expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - before).toBe(1);
    const fullCheckout = new Set(["fetch", "read-tree", "checkout-index", "update-index"]);
    expect(commands.mock.calls.some(([, args]) => args.some((arg) => fullCheckout.has(arg)))).toBe(
      false,
    );
    expect(await fs.readFile(index)).toEqual(indexBefore);
    expect((await fs.stat(index)).mtimeMs).toBe(indexStatBefore.mtimeMs);
  },
);

it.each([false, true])(
  "prepares both create and first-send templates at the new tip (prior sandbox use=%s)",
  async (priorSandboxUse) => {
    const f = await sandboxFixture();
    const { createSession: create, send, install } = f;
    const first = await create("a");
    if (priorSandboxUse) {
      using prepared = await send(first);
      expect(prepared).toBeDefined();
    }
    const target = await f.advance("advanced\n");
    const discovered: string[] = [];
    using _ = observeWorktreeBase((repo, commit) => {
      if (repo === f.repo) {
        discovered.push(commit);
      }
    });
    await f.pass(true);
    expect(discovered).toEqual([]);
    await f.pass();
    await f.pass();
    expect(discovered).toEqual([target]);
    const clone = vi.mocked(f.backend.cloneTemplate);
    const built = vi.mocked(f.backend.createTemplate);
    clone.mockClear();
    built.mockClear();
    install.mockClear();
    const second = await create("b");
    expect(await git(second.workspaceDir, "rev-parse", "HEAD")).toBe(target);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(built).not.toHaveBeenCalled();
    clone.mockClear();
    const phases: string[] = [];
    using prepared = await withDiagnosticsTimelineObserver(
      (name) => {
        phases.push(name);
      },
      () => send(second),
    );
    expect(prepared).toBeDefined();
    expect(await git(prepared!.workspaceDir, "rev-parse", "HEAD")).toBe(target);
    expect(await git(prepared!.workspaceDir, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(prepared!.workspaceDir, "README.md"), "utf8")).toBe(
      "advanced\n",
    );
    expect(
      await fs.readFile(
        path.join(prepared!.workspaceDir, "node_modules/source-derived.txt"),
        "utf8",
      ),
    ).toBe("advanced\n");
    expect(install).not.toHaveBeenCalled();
    expect(built).not.toHaveBeenCalled();
    expect(clone).toHaveBeenCalledTimes(1);
    expect(phases).toContain("worktree.sandbox");
    expect(phases.some((name) => name.endsWith(".snapshot"))).toBe(false);
    discovered.length = 0;
    f.tick(24 * 60 * 60_000);
    await f.pass();
    expect(discovered).toEqual([]);
    expect(install).not.toHaveBeenCalled();
    expect(built).not.toHaveBeenCalled();
  },
);

it("skips idle discovery for a sandbox-writable source until the config makes it read-only", async () => {
  const f = await sandboxFixture();
  await f.createSession("a");
  const target = await f.advance("advanced\n");
  const discovered: string[] = [];
  using _ = observeWorktreeBase((repo, commit) => {
    if (repo === f.repo) {
      discovered.push(commit);
    }
  });
  const writable: OpenClawConfig = {
    ...f.config,
    agents: {
      ...f.config.agents,
      defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } },
    },
  };
  let config = writable;
  const pass = () =>
    prewarmLocalWorkspaceTemplates({
      getConfig: () => config,
      signal: new AbortController().signal,
      shouldDefer: async () => false,
    });
  const clone = vi.mocked(f.backend.cloneTemplate);
  const built = vi.mocked(f.backend.createTemplate);
  clone.mockClear();
  built.mockClear();
  f.install.mockClear();
  await pass();
  await pass();
  expect(discovered).toEqual([]);
  expect(clone).not.toHaveBeenCalled();
  expect(built).not.toHaveBeenCalled();
  expect(f.install).not.toHaveBeenCalled();

  config = f.config;
  await pass();
  await pass();
  expect(discovered).toEqual([target]);
  clone.mockClear();
  built.mockClear();
  const second = await f.createSession("b");
  expect(await git(second.workspaceDir, "rev-parse", "HEAD")).toBe(target);
  expect(clone).toHaveBeenCalledTimes(1);
  expect(built).not.toHaveBeenCalled();

  const service = new ManagedWorktreeService({ getConfig: () => writable });
  await service.create({
    repoRoot: f.repo,
    ownerKind: "session",
    ownerId: "agent:main:ordinary",
    onPromptReady: async () => {},
  });
  expect(built).toHaveBeenCalledOnce();
});

it("does not hand a skipped background refill to dependency preparation", async () => {
  const f = await sandboxFixture();
  await f.createSession("a");
  await f.advance("advanced\n");
  const prewarm = vi.spyOn(managedWorktrees, "prewarm").mockResolvedValue(false);
  f.install.mockClear();
  await f.pass();
  await f.pass();
  expect(prewarm).toHaveBeenCalled();
  expect(f.install).not.toHaveBeenCalled();

  prewarm.mockRestore();
  await f.pass();
  await f.pass();
  expect(f.install).toHaveBeenCalled();
});

it.for(["managed", "sandbox"] as const)(
  "starts a session at its retained base during a newer %s refresh",
  async (kind, { signal }) => {
    const f = await sandboxFixture();
    vi.mocked(Date.now).mockRestore();
    await git(f.repo, "remote", "remove", "origin");
    const first = await f.createSession("first");
    const base = await git(first.workspaceDir, "rev-parse", "HEAD");
    const pass = () =>
      prewarmLocalWorkspaceTemplates({
        getConfig: () => f.config,
        signal,
        shouldDefer: async () => {
          await resolveWorktreeBase(f.repo);
          return false;
        },
      });
    const advance = async (contents: string) => {
      await fs.writeFile(path.join(f.repo, "README.md"), contents);
      await git(f.repo, "commit", "-am", contents);
    };
    await pass();
    await advance("B\n");
    await pass();
    await advance("C\n");
    const entered = createDeferred();
    const release = createDeferred();
    if (kind === "managed") {
      const gate = gateTemplateAdvance();
      void gate.entered.then(entered.resolve);
      void release.promise.then(gate.release);
    } else {
      const clone = vi.mocked(f.backend.cloneTemplate).getMockImplementation()!;
      vi.mocked(f.backend.cloneTemplate).mockImplementation(async (...args) => {
        if (args[2].idleIoPriority && args[0].includes("worktree-projections")) {
          entered.resolve();
          await release.promise;
        }
        await clone(...args);
      });
    }
    const refreshing = pass();
    await awaitGateBeforeSettlement(entered.promise, refreshing, "refresh did not start");
    f.install.mockClear();
    const copies = vi.mocked(f.backend.cloneTemplate).mock.calls.length;
    try {
      let workspace: string;
      if (kind === "managed") {
        const prepared = await withinTest(
          prepareSessionWorktree({
            cfg: f.config,
            target: {
              agentId: "main",
              key: "agent:main:retained-send",
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            },
            workspace: f.repo,
            name: "retained-send",
            checkoutCommit: base,
            runSetupScript: false,
            signal,
            waitBudget: { remainingMs: 0 },
          }),
          signal,
        );
        expect(prepared.ok).toBe(true);
        if (!prepared.ok || !prepared.value.sessionRoot) {
          throw new Error("Startup did not prepare the session's accepted base");
        }
        workspace = prepared.value.sessionRoot;
      } else {
        using prepared = await withinTest(f.send(first), signal);
        expect(prepared).toBeDefined();
        workspace = prepared!.workspaceDir;
        expect(
          await fs.readFile(path.join(workspace, "node_modules/source-derived.txt"), "utf8"),
        ).toBe("base\n");
      }
      expect(await git(workspace, "rev-parse", "HEAD")).toBe(base);
      expect(await git(workspace, "status", "--porcelain")).toBe("");
      expect(await fs.readFile(path.join(workspace, "README.md"), "utf8")).toBe("base\n");
      expect(f.install).not.toHaveBeenCalled();
      expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - copies).toBe(
        kind === "managed" ? 0 : 1,
      );
    } finally {
      release.resolve();
      await refreshing;
    }
  },
);

it("advances the managed template in place as the default branch moves", async () => {
  const f = await fixture();
  await git(f.repo, "remote", "remove", "origin");
  const first = await f.create("first");
  const base = await git(first.path, "rev-parse", "HEAD");
  const [template] = await sourceTemplates();
  const built = vi.mocked(f.backend.createTemplate);
  const clone = vi.mocked(f.backend.cloneTemplate);
  const builds = built.mock.calls.length;
  let target = base;
  for (const contents of ["B\n", "C\n", "D\n"]) {
    target = await advanceLocal(f.repo, contents);
    const clones = clone.mock.calls.length;
    await observingPass(f);
    expect(clone.mock.calls.length).toBe(clones);
    expect(await sourceTemplates()).toEqual([
      expect.objectContaining({
        id: template!.id,
        path: template!.path,
        status: "ready",
        sourceCommit: target,
      }),
    ]);
    expect(await git(template!.path, "rev-parse", "HEAD")).toBe(target);
    expect(await fs.readFile(path.join(template!.path, "README.md"), "utf8")).toBe(contents);
    expect(await git(template!.path, "status", "--porcelain", "--ignored")).toBe("");
  }
  expect(built.mock.calls.length).toBe(builds);

  const clones = clone.mock.calls.length;
  f.tick(60_000);
  const pinnedAt = Date.now();
  const pinned = await f.service.create({ repoRoot: f.repo, name: "pinned", baseRef: base });
  expect(await git(pinned.path, "rev-parse", "HEAD")).toBe(base);
  expect(await fs.readFile(path.join(pinned.path, "README.md"), "utf8")).toBe("base\n");
  expect(await git(pinned.path, "status", "--porcelain")).toBe("");
  expect(clone.mock.calls.length - clones).toBe(1);
  expect(clone.mock.lastCall?.[0]).toBe(template!.path);
  expect(built.mock.calls.length).toBe(builds);
  expect(await git(template!.path, "rev-parse", "HEAD")).toBe(target);
  expect(await sourceTemplates()).toEqual([
    expect.objectContaining({ id: template!.id, sourceCommit: target, lastUsedAt: pinnedAt }),
  ]);
});

it("skips the in-place advance while a reader holds the template", async () => {
  const f = await fixture();
  await git(f.repo, "remote", "remove", "origin");
  await f.create("first");
  const [template] = await sourceTemplates();
  const reader = await retainWorktreeTemplate(process.env, template!, () => {});
  const target = await advanceLocal(f.repo, "B\n");
  try {
    await observingPass(f);
    expect(await sourceTemplates()).toEqual([
      expect.objectContaining({ id: template!.id, sourceCommit: template!.sourceCommit }),
    ]);
    expect(await git(template!.path, "rev-parse", "HEAD")).toBe(template!.sourceCommit);
    // Without origin the create needs local HEAD exactly, so it advances its own clone.
    const created = await f.create("during-reader");
    expect(target).not.toBe(template!.sourceCommit);
    expect(await git(created.path, "rev-parse", "HEAD")).toBe(target);
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("B\n");
    expect(await git(created.path, "status", "--porcelain")).toBe("");
    expect(vi.mocked(f.backend.cloneTemplate).mock.lastCall?.[0]).toBe(template!.path);
  } finally {
    await reader!.release();
  }
  const latest = await advanceLocal(f.repo, "B2\n");
  await observingPass(f);
  expect(await sourceTemplates()).toEqual([
    expect.objectContaining({ id: template!.id, status: "ready", sourceCommit: latest }),
  ]);
});

it("rebuilds the template after an interrupted in-place advance", async () => {
  const f = await fixture();
  await f.create("first");
  const [template] = await sourceTemplates();
  const target = await f.advance("B\n");
  vi.spyOn(registry, "markTemplateReadyAsync").mockRejectedValueOnce(
    new Error("interrupted before republication"),
  );
  await f.pass();
  expect(await sourceTemplates()).toEqual([]);
  await expect(fs.access(template!.path)).rejects.toMatchObject({ code: "ENOENT" });
  const built = vi.mocked(f.backend.createTemplate);
  const builds = built.mock.calls.length;
  const created = await f.create("after-interruption");
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(target);
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("B\n");
  expect(await git(created.path, "status", "--porcelain")).toBe("");
  expect(built.mock.calls.length - builds).toBe(1);
  expect(await sourceTemplates()).toEqual([
    expect.objectContaining({
      cacheKey: template!.cacheKey,
      status: "ready",
      sourceCommit: target,
    }),
  ]);
});

it("holds a create until the in-place advance publishes, then clones the advanced template", async () => {
  const f = await fixture();
  await f.create("first");
  const [template] = await sourceTemplates();
  const target = await f.advance("next\n");
  const gate = gateTemplateAdvance();
  const pass = f.pass();
  await awaitGateBeforeSettlement(gate.entered, pass, "background advance did not start");
  const attempted = createDeferred();
  const retain = vi.mocked(registry.retainTemplateReaderAsync).getMockImplementation()!;
  vi.mocked(registry.retainTemplateReaderAsync).mockImplementation(async (...args) => {
    const result = await retain(...args);
    if ("selection" in args[1] && !result) {
      attempted.resolve();
    }
    return result;
  });
  const before = vi.mocked(f.backend.cloneTemplate).mock.calls.length;
  const creating = f.create("concurrent");
  try {
    await awaitGateBeforeSettlement(attempted.promise, creating, "create did not try the template");
    expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length).toBe(before);
  } finally {
    gate.release();
  }
  const [, created] = await Promise.all([pass, creating]);
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(target);
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("next\n");
  expect(await git(created.path, "status", "--porcelain")).toBe("");
  expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - before).toBe(1);
  expect(vi.mocked(f.backend.cloneTemplate).mock.lastCall?.[0]).toBe(template!.path);
  expect(vi.mocked(f.backend.cloneTemplate).mock.lastCall?.[2].idleIoPriority).not.toBe(true);
  expect(await sourceTemplates()).toEqual([
    expect.objectContaining({ id: template!.id, status: "ready", sourceCommit: target }),
  ]);
});

it("rebuilds unchanged files when checkout policy changes before background preparation", async () => {
  const f = await fixture();
  await git(f.repo, "config", "core.autocrlf", "false");
  await fs.writeFile(path.join(f.repo, "unchanged.txt"), "unchanged\n");
  await git(f.repo, "add", "unchanged.txt");
  await git(f.repo, "commit", "-m", "unchanged file");
  await git(f.repo, "push", "origin", "main");
  const first = await f.create("first");
  expect(await fs.readFile(path.join(first.path, "unchanged.txt"), "utf8")).toBe("unchanged\n");
  await git(f.repo, "config", "core.autocrlf", "true");
  const target = await f.advance("changed\n");
  await f.pass();
  const before = vi.mocked(f.backend.cloneTemplate).mock.calls.length;
  const second = await f.create("second");
  expect(await git(second.path, "rev-parse", "HEAD")).toBe(target);
  expect(await fs.readFile(path.join(second.path, "unchanged.txt"), "utf8")).toBe("unchanged\r\n");
  expect(await fs.readFile(path.join(second.path, "README.md"), "utf8")).toBe("changed\r\n");
  expect(await git(second.path, "status", "--porcelain")).toBe("");
  expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - before).toBe(1);
});

it("coalesces observed advances while the template is advancing", async () => {
  const f = await fixture();
  await git(f.repo, "remote", "remove", "origin");
  await f.create("first");
  const commitAndObserve = async (contents: string) => {
    await fs.writeFile(path.join(f.repo, "README.md"), contents);
    await git(f.repo, "commit", "-am", contents);
    return (await resolveWorktreeBase(f.repo)).commit;
  };
  const b = await commitAndObserve("B\n");
  const published = vi.spyOn(registry, "markTemplateReadyAsync");
  const gate = gateTemplateAdvance();
  const pass = f.pass();
  await awaitGateBeforeSettlement(gate.entered, pass, "background advance did not start");
  await commitAndObserve("C\n");
  const d = await commitAndObserve("D\n");
  gate.release();
  await pass;
  expect((await sourceTemplates()).map((row) => row.sourceCommit)).toEqual([d]);
  expect(published.mock.calls.flatMap((call) => call[6]?.sourceCommit ?? [])).toEqual([b, d]);
  const before = vi.mocked(f.backend.cloneTemplate).mock.calls.length;
  expect(await git((await f.create("latest")).path, "rev-parse", "HEAD")).toBe(d);
  expect(vi.mocked(f.backend.cloneTemplate).mock.calls.length - before).toBe(1);
});

it("keeps the failed discovery deadline when a successful create registers a new recipe", async () => {
  const f = await fixture();
  await f.create("seed");
  expect(recentWorktreeTemplates(process.env).size).toBe(1);
  await expectDiscoveryCooldownAfterFailure(f, f.create);
});

async function discoveryFixture() {
  const f = await fixture();
  // The lease worker uses real time. Start behind it so simulated cooldowns cannot expire a new lease.
  f.tick(-3 * 60_000);
  return f;
}

it("rearms discovery when a new chat resolves the default to the same commit as a pin", async () => {
  const f = await discoveryFixture();
  await f.create("seed");
  const checkoutCommit = await git(f.repo, "rev-parse", "HEAD");
  const pinned = { repoRoot: f.repo, baseRef: "origin/main", checkoutCommit };
  await f.service.create({ ...pinned, name: "pinned" });
  await expectDiscoveryCooldownAfterFailure(f, async (name) => {
    f.tick(31_000);
    const base = await resolveWorktreeBase(f.repo, pinned.baseRef);
    expect(base).toMatchObject({ commit: checkoutCommit, fetchSucceeded: true });
    await f.service.create({ ...pinned, name, checkoutFromRef: true });
  });
});

it("keeps the failed discovery deadline for a source template restored after restart", async () => {
  const f = await sandboxFixture();
  await f.createSession("previous");
  const recipes = recentWorktreeTemplates(process.env);
  expect(recipes.size).toBe(1);
  recipes.clear();

  await expectDiscoveryCooldownAfterFailure(f, f.createSession);
});

it("skips the pin lookup when the filesystem cannot clone a template", async () => {
  const f = await fixture();
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(null);
  const oid = (await f.advance("second commit\n")).slice(0, 12);
  const expected = await git(f.repo, "rev-parse", "HEAD~1");
  const run = vi.spyOn(gitExec, "executeGitCommand");
  const created = await f.service.create({ repoRoot: f.repo, name: "plain", baseRef: `${oid}~1` });
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(expected);
  expect(
    run.mock.calls.some(([, args]) => args.includes("--symbolic-full-name") && args.includes(oid)),
  ).toBe(false);
});

it("leaves no checkout when a parent revision lookup is cancelled", async () => {
  const f = await fixture();
  const oid = (await f.advance("second commit\n")).slice(0, 12);
  await f.create("seed");
  const listed = () => git(f.repo, "worktree", "list", "--porcelain");
  const before = await listed();
  const branches = await git(f.repo, "branch", "--list");
  const controller = new AbortController();
  const run = gitExec.executeGitCommand;
  vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
    const result = await run(cwd, args, options);
    if (args.includes("rev-parse") && args.includes(oid)) {
      controller.abort(new Error("cancel revision lookup"));
    }
    return result;
  });
  await expect(
    f.service.create({
      repoRoot: f.repo,
      name: "parent",
      baseRef: `${oid}~1`,
      signal: controller.signal,
    }),
  ).rejects.toThrow("managed worktree allocation lease operation was aborted");
  expect(controller.signal.aborted).toBe(true);
  expect(await listed()).toBe(before);
  expect(await git(f.repo, "branch", "--list")).toBe(branches);
});

it.each(["hexadecimal", "describe"])(
  "keeps discovery active for a parent selected through a moving %s branch",
  async (kind) => {
    const f = await discoveryFixture();
    const tip = await f.advance("second commit\n");
    const branch = kind === "hexadecimal" ? "facecafe" : `v1.0-3-g${tip.slice(0, 12)}`;
    await git(f.repo, "branch", branch, "HEAD");
    const create = (name: string) =>
      f.service.create({ repoRoot: f.repo, name, baseRef: `${branch}~1` });
    await create("first");
    await expectDiscoveryCooldownAfterFailure(f, create);
  },
);

it.each([
  ["abbreviated", "a different pin"],
  ["describe", "a different pin"],
  ["peeled", "a different pin"],
  ["parent", "a different pin"],
  ["tag object", "a different pin"],
  ["full", "a default checkout"],
  ["source-only", "expiry"],
] as const)(
  "resumes failed discovery for a pinned checkout (%s) after %s",
  async (kind, resume) => {
    const f = await discoveryFixture();
    f.tick(-RECENT_TEMPLATE_MAX_AGE_MS);
    const pinned = await git(f.repo, "rev-parse", "HEAD");
    const newer = await f.advance("newer template\n");
    await f.create("seed");
    let baseRef = pinned;
    if (kind === "abbreviated") {
      baseRef = pinned.slice(0, 12);
    } else if (kind === "peeled") {
      baseRef = `${pinned.slice(0, 12)}^{commit}`;
    } else if (kind === "parent") {
      baseRef = `${newer.slice(0, 12)}~1`;
    } else if (kind === "tag object") {
      await git(f.repo, "tag", "-a", "prior", "-m", "retained base", pinned);
      baseRef = await git(f.repo, "rev-parse", "refs/tags/prior");
    }
    await f.service.create({
      repoRoot: f.repo,
      name: "first-pin",
      baseRef,
      provisionIgnoredFiles: kind !== "source-only",
    });
    const retryAt = await failBackgroundDiscovery(f);
    const expiresAt = Date.now() + RECENT_TEMPLATE_MAX_AGE_MS;

    const tip = await f.advance("recovered\n");
    if (resume === "a default checkout") {
      const latest = await f.create("latest");
      expect(await git(latest.path, "rev-parse", "HEAD")).toBe(tip);
    }
    const observed: string[] = [];
    using _ = observeWorktreeBase((repo, commit) => {
      if (repo === f.repo) {
        observed.push(commit);
      }
    });
    if (kind === "describe") {
      baseRef = `v1.0-3-g${pinned.slice(0, 12)}`;
    }
    const again = await f.service.create({
      repoRoot: f.repo,
      name: "same-pin",
      ...(resume === "expiry" ? { baseRef: "main" } : {}),
      ...(kind === "parent" || kind === "tag object" || kind === "describe"
        ? { baseRef }
        : { checkoutCommit: pinned }),
    });
    expect(await git(again.path, "rev-parse", "HEAD")).toBe(pinned);
    f.tick(retryAt - Date.now() - 1);
    await f.pass();
    expect(observed).toEqual([]);
    f.tick(1);
    if (resume !== "a default checkout") {
      await f.pass();
      expect(observed).toEqual([]);
    }
    if (resume === "a different pin") {
      await f.service.create({ repoRoot: f.repo, name: "new-pin", baseRef: newer });
    } else if (resume === "expiry") {
      f.tick(expiresAt - Date.now() - 1);
      await f.pass();
      expect(observed).toEqual([]);
      f.tick(1);
    }
    await f.pass();
    expect(observed).toEqual([tip]);
  },
);

it("keeps a newer pin eligible when an earlier refresh fails", async ({ signal }) => {
  const f = await discoveryFixture();
  const first = await git(f.repo, "rev-parse", "HEAD");
  const next = await f.advance("next\n");
  await f.create("seed");
  await f.service.create({ repoRoot: f.repo, name: "first-pin", baseRef: first });
  f.tick(31_000);

  const entered = createDeferred();
  const release = createDeferred();
  const run = processExec.runCommandWithTimeout;
  const commands = vi
    .spyOn(processExec, "runCommandWithTimeout")
    .mockImplementation(async (argv, options) => {
      if (argv.includes("ls-remote")) {
        entered.resolve();
        await release.promise;
        throw new Error("origin unavailable");
      }
      return run(argv, options);
    });
  const pass = f.pass();
  try {
    await awaitGateBeforeSettlement(entered.promise, pass, "background fetch did not start");
    await withinTest(
      f.service.create({ repoRoot: f.repo, name: "new-pin", baseRef: next }),
      signal,
    );
  } finally {
    release.resolve();
    await pass;
    commands.mockRestore();
  }

  const tip = await f.advance("back online\n");
  const observed: string[] = [];
  using _ = observeWorktreeBase((repo, commit) => {
    if (repo === f.repo) {
      observed.push(commit);
    }
  });
  f.tick(120_000);
  await f.pass();
  expect(observed).toEqual([tip]);
});

async function failBackgroundDiscovery(f: Awaited<ReturnType<typeof fixture>>) {
  f.tick(31_000);
  const retryAt = Date.now() + 120_000;
  const origin = path.join(f.root, "remote.git");
  const offline = path.join(f.root, "offline.git");
  await fs.rename(origin, offline);
  try {
    await f.pass();
    expect(recentWorktreeTemplates(process.env).size).toBe(0);
  } finally {
    await fs.rename(offline, origin);
  }
  return retryAt;
}

async function expectDiscoveryCooldownAfterFailure(
  f: Awaited<ReturnType<typeof fixture>>,
  create: (name: string) => Promise<unknown>,
) {
  const retryAt = await failBackgroundDiscovery(f);
  await create("resumed");
  expect(recentWorktreeTemplates(process.env).size).toBe(1);
  const tip = await f.advance("after recovery\n");
  const observed: string[] = [];
  using _ = observeWorktreeBase((repo, commit) => {
    if (repo === f.repo) {
      observed.push(commit);
    }
  });
  f.tick(retryAt - Date.now() - 1);
  await f.pass();
  expect(observed).toEqual([]);
  f.tick(1);
  await f.pass();
  expect(observed).toEqual([tip]);
}

it("bounds discovery to recent successful creates, idle admission and a repository cooldown", async () => {
  const f = await fixture();
  const observed: string[] = [];
  using _ = observeWorktreeBase((repo, commit) => {
    if (repo === f.repo) {
      observed.push(commit);
    }
  });
  await f.pass();
  expect(observed).toEqual([]);
  await f.create("first");
  observed.length = 0;
  const state = process.env.OPENCLAW_STATE_DIR;
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(f.root, "other-state"));
  await fs.mkdir(path.join(f.root, "other-state"), { recursive: true });
  await f.pass();
  expect(observed).toEqual([]);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  await f.service.create({ repoRoot: f.repo, name: "sandbox", provisionIgnoredFiles: false });
  const b = await f.advance("B\n");
  await f.pass(true);
  expect(observed).toEqual([]);
  await f.pass();
  expect(observed).toEqual([b]);
  const c = await f.advance("C\n");
  await f.pass();
  expect(observed).toEqual([b]);
  f.tick(90_000);
  await f.pass();
  expect(observed).toEqual([b, c]);
  await f.advance("D\n");
  f.tick(24 * 60 * 60_000);
  await f.pass();
  expect(observed).toEqual([b, c]);
});

it.skipIf(process.platform === "win32").each(["foreground", "idle"] as const)(
  "stops automatic default fetches after the %s refresh times out",
  async (phase) => {
    const f = await fixture();
    if (phase === "idle") {
      await f.create("seed");
    }
    const cached = await git(f.repo, "rev-parse", "refs/remotes/origin/main");
    await f.advance("remote advance\n");
    await git(f.repo, "update-ref", "refs/remotes/origin/main", cached);
    const uploadPack = path.join(f.root, "slow-upload-pack");
    await fs.writeFile(uploadPack, '#!/bin/sh\nsleep 1\nexec git-upload-pack "$@"\n', {
      mode: 0o755,
    });
    // Repository-local `uploadpack` is untrusted and ignored; the operator's global config is not.
    const globalConfig = path.join(f.root, "operator.gitconfig");
    await fs.writeFile(globalConfig, `[remote "origin"]\n\tuploadpack = ${uploadPack}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    const runCommand = processExec.runCommandWithTimeout;
    const fetchTimeouts: number[] = [];
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
      if (argv.includes("fetch")) {
        fetchTimeouts.push(typeof options === "number" ? options : (options.timeoutMs ?? 120_000));
        if (typeof options === "number") {
          return runCommand(argv, 100);
        }
        return runCommand(argv, { ...options, timeoutMs: 100 });
      }
      return runCommand(argv, options);
    });

    if (phase === "foreground") {
      const created = await f.create("fallback");
      expect(await git(created.path, "rev-parse", "HEAD")).toBe(cached);
    } else {
      await f.pass();
    }
    expect(await git(f.repo, "rev-parse", "refs/remotes/origin/main")).toBe(cached);
    f.tick(121_000);
    await f.pass();
    f.tick(121_000);
    await f.pass();

    expect(fetchTimeouts).toEqual([60_000]);
  },
);
