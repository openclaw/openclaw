import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  activateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrant,
} from "../../gateway/mcp-grant-store.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { createAgentToolsSandboxContext } from "../test-helpers/agent-tools-sandbox-context.js";
import { git, gitIdentity, initializeGitFixture } from "../worktrees/git-fixture.test-support.js";
import { closePluginTestAdmissions, createExecution } from "./execute-plugin.test-support.js";
import { prepareCliWorktreeCapability } from "./worktree-capability.js";

const directories = useStateDatabaseTempDirs();
afterEach(() => {
  closePluginTestAdmissions();
  vi.unstubAllEnvs();
});

async function fixture(scopes = ["operator.write"], stateInsideRepository = false) {
  const root = directories.make("cli-worktree-capability-");
  const repo = await fs.realpath(await initializeGitFixture(root, "repo", "README.md", "base\n"));
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(stateInsideRepository ? repo : root, "state"));
  const { context, admission } = await createExecution({
    config: { agents: { defaults: { workspace: repo } }, worktreeAcceleration: false },
    operatorScopes: scopes,
  });
  context.cwd = context.workspaceDir = repo;
  context.hasNativeWorktreeCreationAuthority = () => true;
  context.prepareNativeWorktreeWorkspaceBinding = () => (workspace) => ({
    binding: workspace.cwd,
    revoke: () => {},
  });
  context.backendResolved.pluginId = "anthropic";
  const controller = new AbortController();
  const makeCapability = () => prepareCliWorktreeCapability({ context, signal: controller.signal });
  return { root, repo, context, admission, controller, makeCapability };
}

it("uses an unattended task's admitted authority and preserves dirty or foreign work", async () => {
  const { root, repo, context, admission, makeCapability } = await fixture();
  const other = await fs.realpath(
    await initializeGitFixture(root, "other", "README.md", "other\n"),
  );
  context.params.trigger = "cron";
  const owner = makeCapability();
  const capability = owner.capability;
  const created = await capability.create({ repository: repo, name: "allowed" });
  expect(
    await capability.bindMcpToolCall({ cwd: created.path, input: { path: "relative.txt" } }),
  ).toEqual({ path: "relative.txt", __openclaw_workspace_binding: created.path });
  expect(
    await capability.bindMcpToolCall({
      cwd: repo,
      input: { path: "relative.txt", __openclaw_workspace_binding: "forged" },
    }),
  ).toEqual({ path: "relative.txt" });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  expect(await capability.create({ repository: repo, name: "allowed" })).toEqual(created);
  const reused = makeCapability();
  expect(await reused.capability.create({ repository: repo, name: "allowed" })).toEqual(created);
  await reused.settle();
  await expect(capability.create({ repository: other, name: "foreign" })).rejects.toThrow(
    "outside this task",
  );
  await expect(capability.remove({ path: other })).rejects.toThrow("outside this task");
  const originalEntry = context.params.sessionEntry;
  context.params.sessionEntry = {
    sessionId: context.params.sessionId,
    updatedAt: 0,
    ...originalEntry,
    execHost: "node",
  };
  const remoteCapability = makeCapability().capability;
  context.params.sessionEntry = originalEntry;
  await expect(remoteCapability.create({ repository: repo, name: "remote" })).rejects.toThrow(
    "selected worker",
  );
  await fs.writeFile(path.join(created.path, "README.md"), "retained work\n");
  expect(await capability.remove({ path: created.path })).toEqual({ removed: false });
  await expect(
    capability.bindMcpToolCall({ cwd: created.path, input: { path: "late.txt" } }),
  ).rejects.toThrow("handed back");
  admission.close();
  await expect(capability.create({ repository: repo, name: "late" })).rejects.toThrow(
    "active OpenClaw task",
  );
  await expect(capability.remove({ path: created.path })).rejects.toThrow("active OpenClaw task");
  await owner.settle();
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("retained work\n");
});

it("returns an admitted checkout before minting its first MCP binding", async () => {
  const { repo, context, makeCapability } = await fixture();
  const bind = vi.fn(() => {
    throw new Error("Workspace binding is unavailable.");
  });
  context.prepareNativeWorktreeWorkspaceBinding = () => bind;
  const owner = makeCapability();
  try {
    const created = await owner.capability.create({ repository: repo, name: "lazy-binding" });
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    expect(bind).not.toHaveBeenCalled();
    await expect(
      owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
    ).rejects.toMatchObject({
      name: "CliBackendWorktreeRefusalError",
      reason: "workspace-unavailable",
    });
    expect(bind).toHaveBeenCalledTimes(1);
  } finally {
    await owner.settle();
  }
});

it.each(["unborn", "not-git"])("returns actionable guidance for a %s workspace", async (kind) => {
  const { root, context, makeCapability } = await fixture();
  const workspace = path.join(root, kind);
  await fs.mkdir(workspace);
  if (kind === "unborn") {
    await git(workspace, "init", "-q");
  }
  context.cwd = context.workspaceDir = workspace;
  await expect(
    makeCapability().capability.create({ repository: workspace, name: "refused" }),
  ).rejects.toMatchObject({
    name: "CliBackendWorktreeRefusalError",
    reason: kind === "unborn" ? "repository-empty" : "repository-required",
  });
});

it("readmits an unborn repository after its first commit in the same task", async () => {
  const { root, context, makeCapability } = await fixture();
  const workspace = path.join(root, "unborn-retry");
  await fs.mkdir(workspace);
  await git(workspace, "init", "--template=", "-b", "main");
  context.cwd = context.workspaceDir = workspace;
  context.params.config = {
    agents: { defaults: { workspace } },
    worktreeAcceleration: false,
  };
  const owner = makeCapability();
  const request = { repository: workspace, name: "retry-after-commit" };
  try {
    await expect(owner.capability.create(request)).rejects.toMatchObject({
      name: "CliBackendWorktreeRefusalError",
      reason: "repository-empty",
    });
    await fs.writeFile(path.join(workspace, "README.md"), "first commit\n");
    await git(workspace, "add", "README.md");
    await git(workspace, ...gitIdentity, "-c", "commit.gpgSign=false", "commit", "-m", "initial");
    const created = await owner.capability.create(request);
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("first commit\n");
    expect(await owner.capability.create(request)).toEqual(created);
  } finally {
    await owner.settle();
  }
});

it.each(["tool surface", "operator scope", "repository scope"])(
  "refuses missing %s before creating a checkout",
  async (restriction) => {
    const { root, repo, context, makeCapability } = await fixture(
      restriction === "operator scope" ? ["operator.read"] : undefined,
    );
    if (restriction === "tool surface") {
      context.hasNativeWorktreeCreationAuthority = () => false;
    }
    if (restriction === "repository scope") {
      context.params.config = { agents: { defaults: { workspace: path.join(root, "elsewhere") } } };
    }
    await expect(
      makeCapability().capability.create({ repository: repo, name: "refused" }),
    ).rejects.toMatchObject({
      name: "CliBackendWorktreeRefusalError",
      reason: restriction === "repository scope" ? "repository-denied" : "permission-denied",
    });
    expect(await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/openclaw/")).toBe("");
  },
);

it("holds a clean native checkout through capacity pressure until handback", async () => {
  const { repo, makeCapability } = await fixture();
  const { ManagedWorktreeService } = await import("../worktrees/service.js");
  const service = new ManagedWorktreeService({
    env: { ...process.env },
    getConfig: () => ({ worktreeMaxCount: 1, worktreeAcceleration: false }),
  });
  const owner = makeCapability();
  const created = await owner.capability.create({ repository: repo, name: "in-use" });
  try {
    await expect(
      service.create({ repoRoot: repo, name: "overflow", baseRef: "HEAD" }),
    ).rejects.toThrow("cap 1 reached");
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  } finally {
    await owner.settle();
  }
  const replacement = await service.create({
    repoRoot: repo,
    name: "replacement",
    baseRef: "HEAD",
  });
  expect(await fs.readFile(path.join(replacement.path, "README.md"), "utf8")).toBe("base\n");
  await service.removeIfLossless(replacement.id);
});

it("refuses an ineligible child MCP workspace before host allocation", async () => {
  const { repo, context, makeCapability } = await fixture();
  const grant = mintMcpLoopbackClientGrant({
    context: {
      sessionKey: context.params.sessionKey ?? "agent:main:test",
      senderIsOwner: true,
      workspaceDir: repo,
    },
    runtimeOwnerToken: "native-worktree-test",
    admittedRunContext: context.params.admittedRunContext,
    preparedSandbox: createAgentToolsSandboxContext({ workspaceDir: repo }),
    toolPolicyConfig: context.params.config,
  });
  const capture = activateMcpLoopbackClientGrantCapture({
    token: grant.token,
    runtimeOwnerToken: "native-worktree-test",
    captureKey: "sandbox-capture",
  });
  if (!capture) {
    throw new Error("Missing test capture");
  }
  context.prepareNativeWorktreeWorkspaceBinding = () => capture.prepareWorkspaceBinding();
  const owner = makeCapability();
  try {
    await expect(
      owner.capability.create({ repository: repo, name: "ineligible" }),
    ).rejects.toMatchObject({
      name: "CliBackendWorktreeRefusalError",
      reason: "workspace-unavailable",
      message: expect.stringContaining("managed worktree action"),
    });
    expect(await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/openclaw/")).toBe("");
  } finally {
    await owner.settle();
    revokeMcpLoopbackClientGrant(grant.token);
  }
});

it.skipIf(process.platform === "win32").each(["commit", "blob"])(
  "never invokes a repository transport for a missing %s",
  async (kind) => {
    const { root, repo, makeCapability } = await fixture();
    const object = await git(repo, "rev-parse", kind === "commit" ? "HEAD" : "HEAD:README.md");
    const marker = path.join(root, "transport-ran");
    const script = path.join(root, "transport.mjs");
    let bundleRequests = 0;
    const server = http.createServer((_request, response) => {
      bundleRequests++;
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="worktree-test"' });
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Worktree test HTTP listener has no port");
    }
    await fs.writeFile(
      script,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(1);\n`,
    );
    await git(repo, "config", "core.repositoryformatversion", "1");
    await git(repo, "config", "extensions.partialclone", "origin");
    await git(repo, "config", "remote.origin.promisor", "true");
    await git(repo, "config", "remote.origin.url", "ssh://example.invalid/no-target");
    await git(repo, "config", "fetch.bundleURI", `http://127.0.0.1:${address.port}/bundle`);
    await git(
      repo,
      "config",
      "core.sshCommand",
      `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
    );
    await fs.rm(path.join(repo, ".git", "objects", object.slice(0, 2), object.slice(2)));
    try {
      const owner = makeCapability();
      await expect(
        owner.capability.create({ repository: repo, name: "missing" }),
      ).rejects.toMatchObject({
        name: "CliBackendWorktreeRefusalError",
        reason: "repository-unavailable",
      });
      await owner.settle();
      expect(
        await fs.stat(marker).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(bundleRequests).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps retained native worktrees source-only during later owner cleanup",
  async () => {
    const { root, repo, admission, makeCapability } = await fixture();
    const owner = makeCapability();
    const created = await owner.capability.create({ repository: repo, name: "retained" });
    const { managedWorktrees } = await import("../worktrees/service.js");
    const record = (await managedWorktrees.list()).find((item) => item.path === created.path);
    expect(record).toBeDefined();
    const marker = path.join(root, "filter-ran");
    const script = path.join(root, "filter.mjs");
    await fs.writeFile(
      script,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdin.pipe(process.stdout);\n`,
    );
    await git(
      repo,
      "config",
      "filter.native-test.clean",
      `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
    );
    await fs.mkdir(path.join(repo, ".git", "info"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".git", "info", "attributes"),
      "README.md filter=native-test\n",
    );
    await fs.writeFile(path.join(created.path, "README.md"), "retained work\n");
    admission.close();
    await owner.settle();
    expect(await managedWorktrees.removeIfLossless(record!.id)).toBe(false);
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("retained work\n");
    expect(
      await fs.stat(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  },
);

it("keeps explicit and run-end cleanup inside the admitted repository after repair", async () => {
  const { root, repo, makeCapability } = await fixture();
  const clone = path.join(root, "same-origin-clone");
  await git(root, "clone", repo, clone);
  await git(repo, "config", "remote.origin.url", repo);
  const owner = makeCapability();
  const created = await owner.capability.create({ repository: repo, name: "repaired" });
  const { managedWorktrees } = await import("../worktrees/service.js");
  const original = (await managedWorktrees.list()).find((item) => item.path === created.path);
  expect(original).toBeDefined();
  await git(repo, "worktree", "remove", "--force", "--force", created.path);
  await git(clone, "worktree", "add", "--detach", created.path, "HEAD");
  await expect(
    owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
  ).rejects.toThrow("worktree’s repository changed");
  await expect(owner.capability.create({ repository: repo, name: "repaired" })).rejects.toThrow();
  await expect(owner.capability.remove({ path: created.path })).rejects.toThrow(
    "removal is outside this task",
  );
  await owner.settle();
  expect((await managedWorktrees.list()).find((item) => item.id === original!.id)).toMatchObject({
    repoRoot: original!.repoRoot,
    repoFingerprint: original!.repoFingerprint,
  });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
});

it.each(["same repository", "parent symlink", "backlink repair"])(
  "refuses a checkout replaced by the %s before binding or cleanup",
  async (replacement) => {
    const { repo, makeCapability } = await fixture();
    const owner = makeCapability();
    const created = await owner.capability.create({ repository: repo, name: "replaced" });
    try {
      const { managedWorktrees } = await import("../worktrees/service.js");
      const original = (await managedWorktrees.list()).find((item) => item.path === created.path)!;
      if (replacement === "backlink repair") {
        const adminDir = await git(created.path, "rev-parse", "--absolute-git-dir");
        const forwardLink = await fs.readFile(path.join(created.path, ".git"), "utf8");
        const commonLink = await fs.readFile(path.join(adminDir, "commondir"), "utf8");
        await fs.unlink(path.join(adminDir, "gitdir"));
        await git(repo, "worktree", "repair", created.path);
        expect(await fs.readFile(path.join(created.path, ".git"), "utf8")).toBe(forwardLink);
        expect(await fs.readFile(path.join(adminDir, "commondir"), "utf8")).toBe(commonLink);
      } else {
        await git(repo, "worktree", "remove", "--force", "--force", created.path);
        if (replacement === "same repository") {
          await git(repo, "worktree", "add", created.path, original.branch);
        } else {
          await fs.symlink(repo, created.path, "dir");
        }
      }
      await expect(
        owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
      ).rejects.toThrow("worktree’s repository changed");
      await expect(owner.capability.remove({ path: created.path })).rejects.toThrow(
        "worktree’s repository changed",
      );
    } finally {
      await owner.settle();
    }
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  },
);

it("keeps a child cwd symlink from selecting the parent or another child", async () => {
  const { repo, makeCapability } = await fixture();
  const owner = makeCapability();
  const first = await owner.capability.create({ repository: repo, name: "first" });
  const second = await owner.capability.create({ repository: repo, name: "second" });
  for (const [name, target] of [
    ["parent", repo],
    ["sibling", second.path],
  ] as const) {
    const link = path.join(first.path, name);
    await fs.symlink(target, link, "dir");
    await expect(
      owner.capability.bindMcpToolCall({ cwd: link, input: { path: "README.md" } }),
    ).rejects.toThrow("outside its worktree");
    await fs.unlink(link);
  }
  await owner.settle();
});

it("keeps a retained checkout inside the parent workspace revoked until readmission", async () => {
  const { repo, makeCapability } = await fixture(undefined, true);
  const owner = makeCapability();
  const request = { repository: repo, name: "retained" };
  const created = await owner.capability.create(request);
  expect(created.path.startsWith(`${repo}${path.sep}`)).toBe(true);
  await fs.writeFile(path.join(created.path, "README.md"), "retained work\n");
  expect(await owner.capability.remove({ path: created.path })).toEqual({ removed: false });
  await expect(
    owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
  ).rejects.toThrow("handed back");
  expect(await owner.capability.create(request)).toEqual(created);
  expect(
    await owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
  ).toMatchObject({ __openclaw_workspace_binding: created.path });
  await owner.settle();
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("retained work\n");
});

it("requires host creation authority to readmit a replacement in the same repository", async () => {
  const { repo, context, makeCapability } = await fixture();
  const owner = makeCapability();
  const request = { repository: repo, name: "readmitted" };
  const created = await owner.capability.create(request);
  await git(repo, "worktree", "remove", "--force", "--force", created.path);
  await git(repo, "worktree", "add", "--detach", created.path, "HEAD");
  await expect(
    owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
  ).rejects.toThrow("worktree’s repository changed");
  context.hasNativeWorktreeCreationAuthority = () => false;
  await expect(owner.capability.create(request)).rejects.toThrow("permission to create worktrees");
  context.hasNativeWorktreeCreationAuthority = () => true;
  expect(await owner.capability.create(request)).toEqual(created);
  expect(
    await owner.capability.bindMcpToolCall({ cwd: created.path, input: { path: "README.md" } }),
  ).toMatchObject({ __openclaw_workspace_binding: created.path });
  await owner.settle();
});
