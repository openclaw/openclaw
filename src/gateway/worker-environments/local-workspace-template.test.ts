import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, assert, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import type { prepareSandboxDependencyTemplate } from "../../agents/sandbox/dependency-template.js";
import { prepareLocalSandboxWorkspace } from "../../agents/sandbox/local-workspace.js";
import { createHostSandboxFsBridge } from "../../agents/test-helpers/host-sandbox-fs-bridge.js";
import { withWorktreeAllocationLease } from "../../agents/worktrees/allocation.js";
import { resolveWorktreeBase } from "../../agents/worktrees/base-ref.js";
import { createCopyWorktreeBackend } from "../../agents/worktrees/filesystem-backend.test-support.js";
import * as worktreeGit from "../../agents/worktrees/git.js";
import {
  markManagedWorktreePreparation,
  withWorktreePreparationTiming,
} from "../../agents/worktrees/preparation-timing.js";
import { insertRegistryWorktree } from "../../agents/worktrees/registry.js";
import { IDLE_GC_MS } from "../../agents/worktrees/retention.js";
import { ManagedWorktreeService } from "../../agents/worktrees/service.js";
import { makeWorktreeRecord } from "../../agents/worktrees/service.test-support.js";
import {
  collectWorktreeTemplates,
  retainWorktreeTemplate,
} from "../../agents/worktrees/template-cache.js";
import {
  listTemplatesAsync,
  markTemplateReadyAsync,
} from "../../agents/worktrees/template-registry-async.js";
import { stageSandboxMedia } from "../../auto-reply/reply/stage-sandbox-media.js";
import type { RuntimeMsgContext, TemplateContext } from "../../auto-reply/templating.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withDiagnosticsTimelineObserver } from "../../infra/diagnostics-timeline.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import * as gitExec from "../../infra/git-exec.js";
import { withGitWorkerContext } from "../../infra/git-worker-context.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.message.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { startChatSendDiagnostics } from "../server-methods/chat-send-diagnostics.js";
import {
  initializeLocalWorkspaceProjection,
  type LocalWorkspaceTemplateCloneOptions,
} from "./local-workspace-checkout.js";
import { createLocalWorkspaceBaselineTree } from "./local-workspace-manifest-tree.js";
import { prewarmLocalWorkspaceTemplates } from "./local-workspace-prewarm.js";
import { prepareLocalWorkspaceTemplate } from "./local-workspace-template.js";
import { withWorkspaceHashMemo } from "./workspace-hash-memo.js";
import * as manifestWorker from "./workspace-manifest-worker.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";

const mocks = vi.hoisted(() => ({
  backend: vi.fn(),
  identity: vi.fn<() => Promise<{ key: string; docker: { workdir: string } } | undefined>>(),
  install: vi.fn<typeof prepareSandboxDependencyTemplate>(),
  preparation: vi.fn(),
}));
// mock-isolation: Capture the completed preparation record without the diagnostic queue.
vi.mock("../../infra/diagnostic-events.js", async (original) => ({
  ...(await original<typeof import("../../infra/diagnostic-events.js")>()),
  createQueuedDiagnosticPhaseEmitter: () => mocks.preparation,
}));
// mock-isolation: A portable copy backend exercises template ownership without native mounts.
vi.mock("../../agents/worktrees/filesystem-backend.js", () => ({
  detectWorktreeFilesystemBackend: mocks.backend,
}));
// mock-isolation: The installer writes synthetic dependencies; no real container engine is used.
vi.mock("../../agents/sandbox/dependency-template.js", () => ({
  resolveSandboxDependencyTemplateIdentity: mocks.identity,
  prepareSandboxDependencyTemplate: mocks.install,
  retireSandboxDependencyTemplate: async () => {},
}));

const directories = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await closeStateDatabaseForTest();
    cleanup();
    vi.unstubAllEnvs();
  }),
);
const sandbox = resolveSandboxConfigForAgent();
const read = (root: string, relative: string) => fs.readFile(path.join(root, relative), "utf8");
const git = (root: string, ...args: string[]) => worktreeGit.requireGit(root, args);
const sourceText = "export const version = 'initial';\n";
const firstLock = "lockfileVersion: '9.0'\n# first generation\n";
const secondLock = "lockfileVersion: '9.0'\n# second generation\n";
const dependencyFile = "node_modules/dependency/index.js";
const hostSecrets = [".env.local", ".npmrc"];
const installerSecrets = [...hostSecrets, ".env.installer"];
let backend: ReturnType<typeof createCopyWorktreeBackend>;
let source: string;
let baseCommit: string;
let changedCommit: string;
let sourceCommit: string;
let attributeCommit: string;
let env: NodeJS.ProcessEnv;

async function expectMissing(root: string, ...relatives: string[]) {
  for (const relative of relatives) {
    await expect(fs.lstat(path.join(root, relative))).rejects.toMatchObject({ code: "ENOENT" });
  }
}
async function write(root: string, relative: string, value: string) {
  const target = path.join(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, value);
}
async function installFiles(directory: string, files: Record<string, string>) {
  await write(directory, "node_modules/.modules.yaml", 'virtualStoreDir: ".pnpm"\n');
  for (const [relative, contents] of Object.entries(files)) {
    await write(directory, relative, contents);
  }
  return { installed: true as const };
}
async function checkClones(signal: AbortSignal, check: (checkout: string) => Promise<void>) {
  const clone = await fixture(signal);
  for (const name of ["first", "second"]) {
    await check(await clone(name));
  }
  expect(mocks.install).toHaveBeenCalledOnce();
}
beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitNullConfigPath());
  vi.stubEnv("GIT_CONFIG_SYSTEM", gitNullConfigPath());
  const root = directories.make("openclaw-dependency-template-");
  source = path.join(root, "source");
  env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  await fs.mkdir(source);
  await git(source, "init", "--quiet", "--template=", "-b", "main");
  await git(source, "config", "user.name", "OpenClaw Test");
  await git(source, "config", "user.email", "test@example.invalid");
  await write(source, "source.ts", sourceText);
  await write(source, "pnpm-lock.yaml", firstLock);
  await write(source, "package.json", '{"name":"fixture","private":true}\n');
  await write(source, "packages/tool/package.json", '{"name":"fixture-tool"}\n');
  await write(source, ".agents/.DS_Store", "synthetic metadata\n");
  await write(source, ".gitignore", "node_modules/\n.env*\n.npmrc\nbuild/\n");
  await git(source, "add", ".");
  await git(source, "commit", "--quiet", "-m", "fixture");
  baseCommit = await git(source, "rev-parse", "HEAD");
  await write(source, "source.ts", "export const version = 'updated';\n");
  await git(source, "commit", "--quiet", "-am", "source update");
  sourceCommit = await git(source, "rev-parse", "HEAD");
  await write(source, "pnpm-lock.yaml", secondLock);
  await write(source, "package.json", '{"name":"fixture","private":true,"version":"2.0.0"}\n');
  await write(source, "lock-generation.txt", "second generation\n");
  await git(source, "add", ".");
  await git(source, "commit", "--quiet", "-am", "lockfile update");
  changedCommit = await git(source, "rev-parse", "HEAD");
  await write(source, ".gitattributes", "source.ts text eol=crlf\n");
  await git(source, "add", ".gitattributes");
  await git(source, "commit", "--quiet", "-m", "checkout attributes");
  attributeCommit = await git(source, "rev-parse", "HEAD");
  await write(source, ".gitignore", "\n.env*\n.npmrc\nbuild/\n");
  await git(source, "commit", "--quiet", "-am", "dependency ignore variant");
  const remote = path.join(root, "origin.git");
  await git(root, "clone", "--quiet", "--bare", source, remote);
  await git(source, "remote", "add", "origin", remote);
  await write(source, ".env.local", "synthetic host-only credential\n");
  await write(source, ".npmrc", "synthetic host-only registry credential\n");
  await git(source, "config", "credential.helper", "!echo synthetic-host-credential");
});
beforeEach(() => {
  vi.clearAllMocks();
  backend = createCopyWorktreeBackend();
  mocks.backend.mockResolvedValue(backend);
  mocks.identity.mockResolvedValue({
    key: "pinned-guest-image",
    docker: { workdir: "/workspace" },
  });
  mocks.install.mockImplementation(async ({ directory }) => {
    await expectMissing(directory, ...hostSecrets);
    return installFiles(directory, {
      [dependencyFile]: await read(directory, "pnpm-lock.yaml"),
      "node_modules/source-derived.txt": await read(directory, "source.ts"),
    });
  });
});
async function cloneLocalWorkspaceTemplate(
  params: Omit<Parameters<typeof prepareLocalWorkspaceTemplate>[0], "buildCacheInputs" | "guard"> &
    LocalWorkspaceTemplateCloneOptions & {
      guard: Parameters<typeof prepareLocalWorkspaceTemplate>[0]["guard"] &
        LocalWorkspaceTemplateCloneOptions["guard"];
    },
) {
  const template = await prepareLocalWorkspaceTemplate({ ...params, buildCacheInputs: [] });
  if (!template) {
    return false;
  }
  let outcome: unknown;
  try {
    return await template.clone(params);
  } catch (error) {
    outcome = error;
    throw error;
  } finally {
    await template.record.release(outcome);
  }
}

async function fixture(signal: AbortSignal) {
  const root = directories.make("openclaw-dependency-consumers-");
  const templateRoot = path.join(root, "templates");
  await fs.mkdir(templateRoot);
  return async (name: string, commit = baseCommit) => {
    const temporaryRoot = path.join(root, `${name}-temporary`);
    const destination = path.join(root, name);
    await fs.mkdir(temporaryRoot);
    const manifest = await cloneLocalWorkspaceTemplate({
      source,
      repoRoot: source,
      baseCommit: commit,
      branch: `openclaw/${name}`,
      destination,
      temporaryRoot,
      templateRoot,
      env,
      sandbox,
      guard: {
        signal,
        commitGuard: () => signal.throwIfAborted(),
        requireDiskSpace: async () => {},
      },
    });
    expect(manifest).toMatchObject({
      projectionFingerprints: expect.any(Uint8Array),
      clonedDevice: (await fs.stat(destination, { bigint: true })).dev,
    });
    expect(manifest).toMatchObject(
      await manifestWorker.captureWorkspaceManifestDocument({
        root: destination,
        baseCommit: commit,
        buildCacheInputs: new Set(),
        signal,
      }),
    );
    return destination;
  };
}

it("refreshes source and lockfile changes without rewriting unchanged files", async ({
  signal,
}) => {
  const clone = await fixture(signal);
  const log = { info: vi.fn<(message: string) => void>() };
  const timing = startChatSendDiagnostics(log);
  timing.acknowledge();
  const first = await withDiagnosticsTimelineObserver(timing.observeSpan, () => clone("first"));
  {
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(performance.now() + 2_000);
    timing.finish();
  }
  const detail = "detail.attempt.setup.sandbox.workspace_selection.prepare.reconcile.template";
  expect(log.info.mock.lastCall?.[0]).toContain(`${detail}.build=`);
  expect(log.info.mock.lastCall?.[0]).toContain(`${detail}.select=`);
  expect(log.info.mock.lastCall?.[0]).toContain(`${detail}.clone=`);
  expect(await read(first, dependencyFile)).toBe(firstLock);
  const template = (await listTemplatesAsync(env)).find(
    (record) => record.worktreeRoot === path.join(path.dirname(first), "templates"),
  );
  assert(template, "Template was not reserved");
  const reader = await retainWorktreeTemplate(env, template, () => signal.throwIfAborted());
  assert(reader, "Old generation reader was not retained");
  const readers = [reader];
  await using _ = {
    async [Symbol.asyncDispose]() {
      for (const retained of readers) {
        await retained.release();
      }
    },
  };
  const indexPath = path.join(template.path, ".git", "index");
  const originalIndex = await fs.readFile(indexPath);
  await fs.utimes(path.join(template.path, "source.ts"), 1, 1);
  await write(first, dependencyFile, "consumer edit\n");
  using commands = vi.spyOn(worktreeGit, "runGit");
  const second = await clone("second");
  expect(commands.mock.calls.filter(([, args]) => args.includes("status"))).toEqual([]);
  expect((await fs.readFile(indexPath)).equals(originalIndex)).toBe(true);
  expect(await read(second, dependencyFile)).toBe(firstLock);
  expect(await read(first, dependencyFile)).toBe("consumer edit\n");
  expect(await git(second, "branch", "--show-current")).toBe("openclaw/second");
  expect(mocks.install).toHaveBeenCalledOnce();
  await git(source, "replace", sourceCommit, baseCommit);
  let refreshed: string[];
  try {
    refreshed = await withWorktreePreparationTiming("managed", () =>
      Promise.all([clone("updated-a", sourceCommit), clone("updated-b", sourceCommit)]),
    );
    expect(mocks.preparation.mock.lastCall?.[0].details).toMatchObject({
      templateClone: expect.any(Number),
      templateValidateOutput: expect.any(Number),
    });
  } finally {
    await git(source, "replace", "--delete", sourceCommit);
  }
  for (const checkout of refreshed) {
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(sourceCommit);
    expect(await read(checkout, "source.ts")).toBe("export const version = 'updated';\n");
    expect(await read(checkout, dependencyFile)).toBe(firstLock);
    expect(await read(checkout, "node_modules/source-derived.txt")).toBe(
      "export const version = 'updated';\n",
    );
    expect(await git(checkout, "status", "--porcelain")).toBe("");
  }
  expect(await read(first, "source.ts")).toBe(sourceText);
  expect(backend.createTemplate).toHaveBeenCalledOnce();
  expect(mocks.install).toHaveBeenCalledTimes(2);
  expect(mocks.install.mock.calls[0]![0].scopeKey).not.toBe(
    mocks.install.mock.calls[1]![0].scopeKey,
  );
  const currentTemplate = (await listTemplatesAsync(env)).find(
    (record) =>
      record.worktreeRoot === template.worktreeRoot && record.sourceCommit === sourceCommit,
  );
  assert(currentTemplate, "Refreshed generation was not published");
  const currentReader = await retainWorktreeTemplate(env, currentTemplate, () =>
    signal.throwIfAborted(),
  );
  assert(currentReader, "Current generation reader was not retained");
  readers.push(currentReader);
  const priorStats = new Map<string, Map<string, Awaited<ReturnType<typeof fs.stat>>>>();
  const copy = backend.cloneTemplate;
  backend.cloneTemplate = async (...args) => {
    await copy(...args);
    const files = (await git(args[1], "ls-files", "-z")).split("\0").filter(Boolean);
    priorStats.set(
      args[1],
      new Map(
        await Promise.all(
          files.map(async (file) => [file, await fs.stat(path.join(args[1], file))] as const),
        ),
      ),
    );
  };
  let rewritten = 0;
  const install = mocks.install.getMockImplementation()!;
  mocks.install.mockImplementationOnce(async (params) => {
    for (const file of (await git(params.directory, "ls-files", "-z"))
      .split("\0")
      .filter(Boolean)) {
      const before = priorStats.get(params.directory)?.get(file);
      const after = await fs.stat(path.join(params.directory, file));
      if (!before || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) {
        rewritten++;
      }
    }
    return install(params);
  });
  const third = await withWorktreePreparationTiming("managed", () =>
    clone("changed-lock", changedCommit),
  );
  expect(await read(currentTemplate.path, "pnpm-lock.yaml")).toBe(firstLock);
  expect(await git(currentTemplate.path, "rev-parse", "HEAD")).toBe(sourceCommit);
  expect(await read(third, dependencyFile)).toBe(secondLock);
  expect(await read(third, "pnpm-lock.yaml")).toBe(secondLock);
  expect(mocks.install).toHaveBeenCalledTimes(3);
  expect(rewritten).toBe(3);
  expect(backend.createTemplate).toHaveBeenCalledOnce();
  const selected = (await listTemplatesAsync(env)).find(
    (record) => record.path !== template.path && record.sourceCommit === changedCommit,
  );
  assert(selected, "Updated template was not published");
  expect(mocks.preparation.mock.lastCall?.[0].details).toMatchObject({
    template: "warm",
    "template.identity": `${selected.backend}:${selected.cacheKey}:${selected.contentKey}`,
    "template.reason": "ready",
    "template.missReason": "commit-changed",
    "template.refreshRejectReason": undefined,
    "template.validationFailure": undefined,
    "template.refreshErrorClass": undefined,
    "template.priorSourceCommit": sourceCommit.slice(0, 12),
    "template.requestedSourceCommit": changedCommit.slice(0, 12),
  });
  for (const commit of [baseCommit, sourceCommit, changedCommit]) {
    const reused = await clone(`return-${commit}`, commit);
    expect(await git(reused, "rev-parse", "HEAD")).toBe(commit);
    expect(await read(reused, dependencyFile)).toBe(
      commit === changedCommit ? secondLock : firstLock,
    );
    expect(await read(reused, "node_modules/source-derived.txt")).toBe(
      commit === baseCommit ? sourceText : "export const version = 'updated';\n",
    );
    if (commit === baseCommit) {
      await withEnvAsync({ OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR }, async () => {
        const image = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
        const original = path.join(env.OPENCLAW_STATE_DIR!, "media/inbound/template-photo.png");
        await fs.mkdir(path.dirname(original), { recursive: true });
        await fs.writeFile(original, image);
        const media = [
          { path: original, url: "media://inbound/template-photo.png", contentType: "image/png" },
        ];
        const message = buildPersistedUserTurnMessage({ text: "Describe the photo", media });
        const ctx: RuntimeMsgContext = { media };
        await stageSandboxMedia({
          ctx,
          sessionCtx: ctx as TemplateContext,
          agentId: "main",
          sessionKey: "agent:main:template-photo",
          workspaceDir: reused,
          cfg: {
            agents: {
              entries: { main: { workspace: reused } },
              defaults: { skipBootstrap: true, sandbox: { mode: "all", workspaceAccess: "rw" } },
            },
          },
        });
        const staged = ctx.media?.[0];
        assert(staged?.path && staged.staged, "retained-template attachment was not staged");
        expect(staged.workspaceDir).toBe(reused);
        expect(await fs.readFile(path.join(reused, staged.path))).toEqual(image);
        const provider = await materializeProviderContext({
          context: { messages: [message] },
          workspaceDir: reused,
          workspaceOnly: true,
          sandbox: { root: reused, bridge: createHostSandboxFsBridge(reused) },
        });
        expect(provider.messages[0]?.content).toContainEqual({
          type: "image",
          data: image.toString("base64"),
          mimeType: "image/png",
        });
      });
    }
  }
  expect(mocks.install).toHaveBeenCalledTimes(3);
  expect(await read(template.path, "pnpm-lock.yaml")).toBe(firstLock);
  expect(await read(template.path, "source.ts")).toBe(sourceText);
  const attributes = await withWorktreePreparationTiming("sandbox", () => {
    markManagedWorktreePreparation();
    return clone("attributes", attributeCommit);
  });
  expect(await read(attributes, "source.ts")).toBe("export const version = 'updated';\r\n");
  expect(backend.createTemplate).toHaveBeenCalledTimes(2);
  expect(mocks.preparation.mock.lastCall?.[0].details).toMatchObject({
    template: "cold",
    "template.reason": "ready",
    "template.missReason": "commit-changed",
    "template.refreshRejectReason": "attributes-changed",
  });
});

it.for(["exit-nonzero", "timeout", "no-output-timeout", "signal", "output-truncated"] as const)(
  "reports a sandbox cold rebuild after a failed diff probe (%s)",
  async (errorClass, { signal }) => {
    const clone = await fixture(signal);
    await clone("seed");
    const execute = gitExec.executeGitCommand;
    let failedProbes = 0;
    using _ = vi.spyOn(gitExec, "executeGitCommand").mockImplementation((cwd, args, options) => {
      if (args.includes("diff-tree")) {
        failedProbes++;
        return Promise.resolve({
          ...createCommandResult({
            code: errorClass === "output-truncated" ? 0 : 128,
            termination:
              errorClass === "exit-nonzero" || errorClass === "output-truncated"
                ? "exit"
                : errorClass,
            stdoutTruncatedBytes: errorClass === "output-truncated" ? 1 : undefined,
            stderr: "synthetic private diff detail",
          }),
          timeoutMs: 0,
        });
      }
      return execute(cwd, args, options);
    });
    const result = await withWorktreePreparationTiming("sandbox", () => {
      markManagedWorktreePreparation();
      return clone("advanced", sourceCommit);
    });
    expect(await git(result, "rev-parse", "HEAD")).toBe(sourceCommit);
    expect(await read(result, "node_modules/source-derived.txt")).toBe(
      "export const version = 'updated';\n",
    );
    expect(failedProbes).toBe(1);
    const details = mocks.preparation.mock.lastCall?.[0].details;
    expect(details).toMatchObject({
      kind: "sandbox",
      template: "cold",
      "template.reason": "ready",
      "template.missReason": "commit-changed",
      "template.refreshRejectReason": "diff-probe-failed",
      "template.refreshErrorClass": errorClass,
    });
    expect(JSON.stringify(details)).not.toContain("synthetic private diff detail");
  },
);

async function warmTemplate(signal: AbortSignal, repo: string, commit: string) {
  const root = directories.make("warm-template-");
  const options = {
    source: repo,
    repoRoot: repo,
    temporaryRoot: root,
    templateRoot: root,
    env,
    sandbox,
    buildCacheInputs: [],
    guard: {
      signal,
      commitGuard: () => signal.throwIfAborted(),
      requireDiskSpace: async () => {},
    },
  };
  const seed = await prepareLocalWorkspaceTemplate({ ...options, baseCommit: commit });
  assert(seed);
  await seed.record.release();
  return options;
}

async function advancingTree(signal: AbortSignal, count: number) {
  const repo = directories.make("advancing-source-");
  await git(source, "clone", "--quiet", "--no-checkout", source, repo);
  await git(repo, "checkout", "--quiet", baseCommit);
  const commit = async () => {
    await git(repo, "add", "-A");
    await git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "generation",
    );
    return git(repo, "rev-parse", "HEAD");
  };
  const update = async (limit: number, prefix: string) => {
    for (let i = 0; i < limit; i++) {
      await write(repo, `src/file-${i}`, `${prefix}-${i}\n`);
    }
  };
  await update(count, "a");
  const prior = await commit();
  const options = await warmTemplate(signal, repo, prior);
  await update(10, "b");
  const advance = await commit();
  await update(count, "c");
  await write(repo, "src/file-0", "a-0\n");
  await write(repo, "src/file-2", "a-2\n");
  await fs.rename(path.join(repo, "src/file-0"), path.join(repo, "renamed file"));
  await fs.unlink(path.join(repo, "src/file-1"));
  await fs.chmod(path.join(repo, "src/file-2"), 0o755);
  await fs.symlink("renamed file", path.join(repo, "alias"));
  const rewrite = await commit();
  await git(repo, "replace", advance, prior);
  await write(repo, "untracked.txt", "local\n");
  await write(repo, "build/output.js", "ignored\n");
  return { options, prior, advance, rewrite };
}

it.skipIf(process.platform === "win32")(
  "hashes only changed files when a warm template advances and matches a full scan",
  async ({ signal }) => {
    const { options, prior, advance, rewrite } = await advancingTree(signal, 128);
    const capture = manifestWorker.captureTemplateWorkspaceManifest;
    const metrics = { contentHashCount: 0, memoHitCount: 0 };
    using _ = vi
      .spyOn(manifestWorker, "captureTemplateWorkspaceManifest")
      .mockImplementation((...args) =>
        withGitWorkerContext(
          {
            consumeInput() {},
            notify() {},
            async request() {
              throw new Error("Manifest capture unexpectedly requested a host operation");
            },
          },
          () => withWorkspaceHashMemo(new Map(), () => capture(...args), metrics),
        ),
      );
    for (const [name, target, hashes] of [
      ["advance", advance, 10],
      ["rewrite", rewrite, 127],
    ] as const) {
      const destination = path.join(options.templateRoot, name);
      const selected = await prepareLocalWorkspaceTemplate({
        ...options,
        baseCommit: target,
        requestForAgent: "main",
      });
      assert(selected);
      try {
        expect(selected.record.sourceCommit).toBe(prior);
        metrics.contentHashCount = 0;
        const manifest = await selected.clone({
          ...options,
          baseCommit: target,
          branch: name,
          destination,
        });
        expect(metrics.contentHashCount).toBe(hashes);
        expect(manifest).toMatchObject(
          await manifestWorker.captureWorkspaceManifestDocument({
            root: destination,
            baseCommit: target,
            buildCacheInputs: new Set(),
            signal,
          }),
        );
        await expectMissing(destination, "untracked.txt", "build/output.js");
        expect(await read(destination, dependencyFile)).toBe(firstLock);
        if (target === rewrite) {
          await expectMissing(destination, "src/file-0", "src/file-1");
          expect(await fs.readlink(path.join(destination, "alias"))).toBe("renamed file");
          expect((await fs.stat(path.join(destination, "src/file-2"))).mode & 0o111).not.toBe(0);
        }
      } finally {
        await selected.record.release();
      }
    }
    expect(mocks.install).toHaveBeenCalledOnce();
  },
);

it("rescans after a missing or incomplete diff and never returns a failed checkout", async ({
  signal,
}) => {
  const options = await warmTemplate(signal, source, baseCommit);
  const selected = await prepareLocalWorkspaceTemplate({
    ...options,
    baseCommit: sourceCommit,
    requestForAgent: "main",
  });
  assert(selected);
  try {
    const shallow = directories.make("shallow-source-");
    await git(shallow, "init", "--quiet", "--template=");
    using captures = vi.spyOn(manifestWorker, "captureTemplateWorkspaceManifest");
    const clone = (branch: string, repo: string) =>
      selected.clone({
        ...options,
        source: repo,
        baseCommit: sourceCommit,
        branch,
        destination: path.join(options.templateRoot, branch),
      });
    await expect(clone("dropped", path.join(shallow, "absent"))).rejects.toThrow();
    await expect(clone("missing-target", shallow)).rejects.toThrow(/file enumeration failed/);
    await git(shallow, "fetch", "--quiet", "--depth=1", source, sourceCommit);
    expect((await worktreeGit.runGit(shallow, ["cat-file", "-e", baseCommit])).code).not.toBe(0);
    const execute = gitExec.executeGitCommand;
    {
      using _ = vi.spyOn(gitExec, "executeGitCommand").mockImplementation((cwd, args, opts) => {
        if (args.includes("checkout")) {
          return Promise.resolve({
            ...createCommandResult({ code: null, termination: "signal" }),
            timeoutMs: 0,
          });
        }
        return execute(cwd, args, opts);
      });
      await expect(clone("interrupted", source)).rejects.toThrow(/checkout/);
    }
    expect(captures).not.toHaveBeenCalled();
    for (const scenario of ["missing", "truncated", "incomplete", "interrupted-probe"]) {
      using _ = vi.spyOn(gitExec, "executeGitCommand").mockImplementation((cwd, args, opts) => {
        if (args.includes("diff-tree") && scenario !== "missing") {
          return Promise.resolve({
            ...createCommandResult({
              stdout: scenario === "incomplete" ? "sour" : "",
              stdoutTruncatedBytes: scenario === "truncated" ? 1 : undefined,
              termination: scenario === "interrupted-probe" ? "signal" : "exit",
            }),
            timeoutMs: 0,
          });
        }
        return execute(cwd, args, opts);
      });
      const manifest = await clone(scenario, scenario === "missing" ? shallow : source);
      expect(captures.mock.lastCall?.[0].previous).toBeUndefined();
      expect(manifest).toMatchObject(
        await manifestWorker.captureWorkspaceManifestDocument({
          root: path.join(options.templateRoot, scenario),
          baseCommit: sourceCommit,
          buildCacheInputs: new Set(),
          signal,
        }),
      );
    }
  } finally {
    await selected.record.release();
  }
});

it("retains dependencies without credentials or install debris", async ({ signal }) => {
  const rm = fs.rm;
  using _ = vi.spyOn(fs, "rm").mockImplementation((target, options) => {
    if (path.basename(String(target)) === "build" && options?.recursive) {
      throw new Error("Bulk template cleanup entered the Gateway libuv pool");
    }
    return rm(target, options);
  });
  mocks.install.mockImplementation(async ({ directory }) => {
    await expectMissing(directory, ...hostSecrets);
    return installFiles(directory, {
      [dependencyFile]: "root dependency\n",
      [`packages/tool/${dependencyFile}`]: "workspace dependency\n",
      "build/output.js": "generated output\n",
      "untracked-output.txt": "generated output\n",
      ".env.installer": "synthetic installer output\n",
    });
  });
  await checkClones(signal, async (checkout) => {
    expect(await read(checkout, dependencyFile)).toBe("root dependency\n");
    expect(await read(checkout, `packages/tool/${dependencyFile}`)).toBe("workspace dependency\n");
    expect(await read(checkout, ".git/config")).not.toContain("credential");
    await expectMissing(checkout, ...installerSecrets, "build", "untracked-output.txt");
  });
});

it.for(["none", "same", "previous"])(
  "applies idempotent fetch defaults from a reused template (existing origin: %s)",
  async (configured, { signal }) => {
    const clone = await fixture(signal);
    const priorUrl = await git(source, "config", "remote.origin.url");
    const url = "https://github.com/example/projection.git";
    if (configured !== "none") {
      await git(
        source,
        "config",
        "remote.origin.url",
        configured === "same" ? url : "https://github.com/example/previous.git",
      );
    }
    const seed = await clone("old-fetch-defaults");
    await git(source, "config", "remote.origin.url", url);
    vi.stubEnv(
      "GIT_CONFIG_PARAMETERS",
      "'remote.origin.url=https://github.com/ambient/poison.git'",
    );
    try {
      const projectionPath = path.join(path.dirname(seed), "templates", "fetch-proof", "workspace");
      const initial = await withWorktreeAllocationLease({ env, signal }, async (allocation) => {
        const templateRoot = path.dirname(path.dirname(projectionPath));
        const template = await prepareLocalWorkspaceTemplate({
          source,
          repoRoot: source,
          baseCommit,
          temporaryRoot: templateRoot,
          templateRoot,
          env,
          sandbox,
          buildCacheInputs: [],
          guard: { ...allocation, signal },
        });
        try {
          return await initializeLocalWorkspaceProjection({
            owner: {
              agentId: "main",
              sessionKey: "agent:main:fetch-proof",
              sessionId: "fetch-proof",
              lifecycleRevision: null,
              assertCurrent: () => {},
              env,
              worktree: makeWorktreeRecord(source, "fetch-proof", { branch: "guest" }),
            },
            projectionPath,
            baseCommit,
            signal,
            assertCurrent: () => {},
            buildCacheInputs: async () => [],
            dependencies: { template, allocation },
          });
        } finally {
          await template?.record.release();
        }
      });
      expect(mocks.install).toHaveBeenCalledOnce();
      expect(await read(projectionPath, ".agents/.DS_Store")).toBe("synthetic metadata\n");
      expect(initial.preparedDirectories).toContain(".agents/skills");
      expect(initial.preparedDirectories).not.toContain(".agents");
      const cached = parseWorkerWorkspaceManifest(initial.rawManifest, initial.manifestRef);
      expect(cached.directories).not.toContain(".agents");
      const fresh = await manifestWorker.captureWorkspaceManifestDocument({
        root: projectionPath,
        baseCommit,
        buildCacheInputs: new Set(),
        signal,
      });
      expect(createLocalWorkspaceBaselineTree(cached, initial.preparedDirectories)).toEqual(
        createLocalWorkspaceBaselineTree(
          parseWorkerWorkspaceManifest(fresh.rawManifest, fresh.manifestRef),
        ),
      );
      vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
      expect(await git(projectionPath, "config", "--get-all", "remote.origin.url")).toBe(url);
      expect(await git(projectionPath, "config", "--get-all", "openclaw.projection")).toBe("true");
      const config = await read(projectionPath, ".git/config");
      for (const remote of ["origin", url.slice(0, -4), url]) {
        expect(config.split(`[remote "${remote}"]`)).toHaveLength(2);
        expect(await git(projectionPath, "config", "--get-all", `remote.${remote}.promisor`)).toBe(
          "true",
        );
        expect(
          await git(projectionPath, "config", "--get-all", `remote.${remote}.partialclonefilter`),
        ).toBe("blob:none");
      }
    } finally {
      vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
      await git(source, "config", "remote.origin.url", priorUrl);
    }
  },
);

it.for([
  "external virtual store",
  "install failure",
  "tracked source changed",
  "failed install changed tracked source",
])("caches a clean source-only fallback after %s", async (failure, { signal }) => {
  const sourceChanged = failure.includes("tracked source");
  mocks.install.mockImplementation(async ({ directory }) => {
    if (failure === "external virtual store") {
      await write(directory, "node_modules/.modules.yaml", 'virtualStoreDir: "../.pnpm"\n');
      await write(directory, ".pnpm/dependency/index.js", "external virtual store\n");
      await fs.symlink(
        "../.pnpm/dependency",
        path.join(directory, "node_modules/dependency"),
        "dir",
      );
      return { installed: true };
    }
    await installFiles(directory, {
      [dependencyFile]: "partial installation\n",
      ".env.installer": "synthetic installer output\n",
      ...(sourceChanged ? { "source.ts": "changed by install\n" } : {}),
    });
    return failure === "install failure" || failure === "failed install changed tracked source"
      ? { installed: false, reason: "synthetic install failure" }
      : { installed: true };
  });
  await checkClones(signal, async (checkout) => {
    expect(await read(checkout, "source.ts")).toBe(sourceText);
    expect(await read(checkout, "pnpm-lock.yaml")).toBe(firstLock);
    await expectMissing(checkout, ...installerSecrets, "node_modules", ".pnpm");
  });
  expect(backend.createTemplate).toHaveBeenCalledTimes(sourceChanged ? 2 : 1);
});

it("rebuilds source when an installer populates a submodule", async ({ signal }) => {
  const root = directories.make("openclaw-nested-dependency-");
  const nested = path.join(root, "nested");
  const marker = path.join(root, "filter-ran");
  const filter = path.join(root, "filter.cjs");
  await fs.mkdir(nested);
  await git(nested, "init", "--quiet", "--template=", "-b", "main");
  await git(nested, "config", "user.name", "OpenClaw Test");
  await git(nested, "config", "user.email", "test@example.invalid");
  await write(nested, "notes.txt", "initial\n");
  await git(nested, "add", ".");
  await git(nested, "commit", "--quiet", "-m", "nested fixture");
  const nestedCommit = await git(nested, "rev-parse", "HEAD");
  const privateIndex = { env: { ...process.env, GIT_INDEX_FILE: path.join(root, "index") } };
  await worktreeGit.requireGit(source, ["read-tree", baseCommit], privateIndex);
  await worktreeGit.requireGit(
    source,
    ["update-index", "--add", "--cacheinfo", `160000,${nestedCommit},embedded`],
    privateIndex,
  );
  const tree = await worktreeGit.requireGit(source, ["write-tree"], privateIndex);
  const commit = await git(source, "commit-tree", tree, "-p", baseCommit, "-m", "nested source");
  await fs.writeFile(
    filter,
    `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write(fs.readFileSync(0));`,
  );
  mocks.install.mockImplementation(async ({ directory }) => {
    const embedded = path.join(directory, "embedded");
    await git(directory, "clone", "--quiet", "--template=", nested, embedded);
    await git(embedded, "config", "filter.nested.clean", `node "${filter}"`);
    await write(embedded, ".git/info/attributes", "notes.txt filter=nested\n");
    await write(embedded, "notes.txt", "changed\n");
    return installFiles(directory, { [dependencyFile]: "installer output\n" });
  });
  const clone = await fixture(signal);
  for (const name of ["first", "second"]) {
    const checkout = await clone(name, commit);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(commit);
    await expectMissing(checkout, "embedded/.git", "embedded/notes.txt", "node_modules");
  }
  await expectMissing(root, "filter-ran");
  expect(mocks.install).toHaveBeenCalledOnce();
  expect(backend.createTemplate).toHaveBeenCalledTimes(2);
});

function prewarmFixture() {
  const state = directories.make("openclaw-dependency-prewarm-");
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: { mode: "non-main" } },
      entries: { main: { workspace: source } },
    },
  };
  const prepare = (signal: AbortSignal) =>
    prewarmLocalWorkspaceTemplates({ getConfig: () => config, signal });
  setRuntimeConfigSnapshot(config, config);
  const prewarmEnv = { ...process.env };
  const templateRoot = path.join(state, "worktree-projections");
  const clone = (name: string, commit: string, signal: AbortSignal) =>
    withWorktreeAllocationLease({ env: prewarmEnv, signal }, (guard) =>
      cloneLocalWorkspaceTemplate({
        source,
        repoRoot: source,
        baseCommit: commit,
        branch: `openclaw/${name}`,
        destination: path.join(templateRoot, name),
        temporaryRoot: templateRoot,
        templateRoot,
        env: prewarmEnv,
        sandbox,
        guard: { ...guard, signal: guard.signal ?? signal },
      }),
    );
  const seed = async (signal: AbortSignal) => {
    const usedAt = Date.now();
    using _ = vi.spyOn(Date, "now").mockReturnValue(usedAt);
    await new ManagedWorktreeService({ getConfig: () => config }).create({
      repoRoot: source,
      name: path.basename(state).toLowerCase(),
      baseRef: baseCommit,
      provisionIgnoredFiles: false,
      signal,
    });
    await fs.mkdir(templateRoot, { recursive: true });
    await clone("prior-session", baseCommit, signal);
    mocks.install.mockClear();
    return usedAt;
  };
  return { state, config, env: prewarmEnv, templateRoot, prepare, seed, clone };
}

function holdInstall() {
  const started = createDeferred<AbortSignal>();
  const release = createDeferred();
  const install = mocks.install.getMockImplementation()!;
  mocks.install.mockImplementationOnce(async (params) => {
    if (!params.signal) {
      throw new Error("Background install needs cancellation");
    }
    started.resolve(params.signal);
    await release.promise;
    params.signal.throwIfAborted();
    return await install(params);
  });
  const waitForStart = (preparation: Promise<void>) =>
    awaitGateBeforeSettlement(started.promise, preparation, "Background install did not start");
  return { waitForStart, release };
}

it("prepares the exact non-default commit after a source-only chat starts", async ({ signal }) => {
  const warmed = prewarmFixture();
  mocks.install.mockResolvedValueOnce({ installed: false, reason: "fixture install failed" });
  await warmed.seed(signal);
  const service = new ManagedWorktreeService({ getConfig: () => warmed.config });
  const start = async (name: string) => {
    const agentId = "main";
    const sessionKey = `agent:${agentId}:dashboard:${name}`;
    const worktree = await service.create({
      repoRoot: source,
      name: `${path.basename(warmed.state).toLowerCase()}-${name}`,
      baseRef: sourceCommit,
      ownerKind: "session",
      ownerId: sessionKey,
      provisionIgnoredFiles: false,
      signal,
    });
    await replaceSessionEntry(
      { agentId, sessionKey },
      {
        sessionId: randomUUID(),
        updatedAt: 1,
        worktree: {
          id: worktree.id,
          branch: worktree.branch,
          repoRoot: source,
        },
      },
    );
    return await prepareLocalSandboxWorkspace({
      cfg: warmed.config,
      agentId,
      sessionKey,
      workspaceDir: worktree.path,
      sandbox,
      signal,
    });
  };
  let install: ReturnType<typeof holdInstall> | undefined;
  let preparation: Promise<void> | undefined;
  try {
    using first = await start("first");
    assert(first);
    await expectMissing(first.workspaceDir, dependencyFile);
    expect(mocks.install).not.toHaveBeenCalled();
    await prewarmLocalWorkspaceTemplates({
      getConfig: () => warmed.config,
      signal,
      shouldDefer: async () => true,
    });
    expect(mocks.install).not.toHaveBeenCalled();

    let failedCommit: string | undefined;
    mocks.install.mockImplementationOnce(async ({ directory }) => {
      failedCommit = await git(directory, "rev-parse", "HEAD");
      throw new Error("temporary install failure");
    });
    await warmed.prepare(signal);
    expect(failedCommit).toBe(sourceCommit);

    install = holdInstall();
    preparation = warmed.prepare(signal);
    await withinTest(install.waitForStart(preparation), signal);
    using concurrent = await start("concurrent");
    assert(concurrent);
    // The only ready generation sits across a .gitattributes change, so this start is
    // source-only rather than a clone that would keep the newer line endings.
    expect(await git(concurrent.workspaceDir, "rev-parse", "HEAD")).toBe(sourceCommit);
    await expectMissing(concurrent.workspaceDir, dependencyFile);
    install.release.resolve();
    await preparation;

    using next = await start("next");
    assert(next);
    expect(await git(next.workspaceDir, "rev-parse", "HEAD")).toBe(sourceCommit);
    expect(await read(next.workspaceDir, dependencyFile)).toBe(firstLock);
    await expectMissing(first.workspaceDir, dependencyFile);
  } finally {
    install?.release.resolve();
    await preparation;
    clearRuntimeConfigSnapshot();
  }
});

it("starts sandbox chats from ready dependencies while the default branch advances during a build", async ({
  signal,
}) => {
  const warmed = prewarmFixture();
  const remote = await git(source, "remote", "get-url", "origin");
  const prior = await git(remote, "rev-parse", "refs/heads/main");
  const { templateRoot } = warmed;
  const inputs = {
    source,
    repoRoot: source,
    temporaryRoot: templateRoot,
    templateRoot,
    env: warmed.env,
    sandbox,
    buildCacheInputs: [],
    guard: { signal, commitGuard: () => signal.throwIfAborted() },
  };
  const worktrees: string[] = [];
  const chats: Promise<Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>>[] = [];
  const measurement = process.env.OPENCLAW_SANDBOX_TEMPLATE_BENCH === "1";
  const attributes = ".git/info/attributes";
  const filterConfig = "filter.template-fixture.clean";
  await warmed.seed(signal);
  const { waitForStart, release } = holdInstall();
  let preparation: Promise<void> | undefined;
  try {
    await git(remote, "update-ref", "refs/heads/main", sourceCommit);
    preparation = prepareLocalWorkspaceTemplate({
      ...inputs,
      baseCommit: sourceCommit,
      backgroundUsedAt: Date.now(),
    }).then(async (template) => {
      await template?.record.release();
    });
    await withinTest(waitForStart(preparation), signal);
    const next = await git(
      remote,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${sourceCommit}^{tree}`,
      "-p",
      sourceCommit,
      "-m",
      "new default",
    );
    await git(remote, "update-ref", "refs/heads/main", next);
    await git(source, "fetch", "--quiet", "origin", next);
    const sessions = [];
    for (let index = 0; index < 5; index++) {
      const id = randomUUID();
      const agentId = `test-${index}`;
      const sessionKey = `agent:${agentId}:dashboard:${id}`;
      const canonical = path.join(warmed.state, id);
      const branch = "openclaw/" + id;
      const commit = index === 0 ? sourceCommit : index === 4 ? changedCommit : next;
      await git(source, "worktree", "add", "--quiet", "-b", branch, canonical, commit);
      worktrees.push(canonical);
      await insertRegistryWorktree(
        warmed.env,
        makeWorktreeRecord(source, id, {
          path: canonical,
          branch,
          ownerId: sessionKey,
        }),
      );
      await replaceSessionEntry(
        { agentId, sessionKey },
        { sessionId: id, updatedAt: 1, worktree: { id, branch, repoRoot: source } },
      );
      sessions.push({ agentId, sessionKey, canonical, commit });
    }
    const [edited, , withUntrackedPackage, withEditedLockfile] = sessions;
    assert(edited && withUntrackedPackage && withEditedLockfile);
    await write(edited.canonical, "source.ts", "local edit\n");
    if (!measurement) {
      const filter = path.join(warmed.state, "filter.cjs");
      await write(
        warmed.state,
        "filter.cjs",
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(warmed.state, "filter-ran"))}, "ran"); process.stdout.write(fs.readFileSync(0));`,
      );
      await write(source, attributes, "pnpm-lock.yaml filter=template-fixture\n");
      await git(source, "config", filterConfig, `node "${filter}"`);
      await fs.utimes(path.join(edited.canonical, "pnpm-lock.yaml"), 1, 1);
      await write(
        withUntrackedPackage.canonical,
        "packages/new/package.json",
        '{"name":"new-local-package"}\n',
      );
      await write(withEditedLockfile.canonical, "pnpm-lock.yaml", secondLock);
    }
    const timer = measurement ? setTimeout(() => release.resolve(), 4000) : undefined;
    const started = performance.now();
    const waits: number[] = [];
    const selections: number[] = [];
    let foregroundBuilds = 0;
    for (const { agentId, sessionKey, canonical } of sessions) {
      chats.push(
        withDiagnosticsTimelineObserver(
          (phase) => {
            if (phase.endsWith(".template.select")) {
              const start = performance.now();
              return () => {
                selections.push(Math.round(performance.now() - start));
              };
            }
            if (phase.endsWith(".template.build")) {
              foregroundBuilds++;
            }
            return undefined;
          },
          () =>
            prepareLocalSandboxWorkspace({
              cfg: warmed.config,
              agentId,
              sessionKey,
              workspaceDir: canonical,
              sandbox,
              signal,
            }),
        ).then((projection) => {
          waits.push(Math.round(performance.now() - started));
          return projection;
        }),
      );
    }
    const projections = await withinTest(Promise.all(chats), signal).finally(() =>
      clearTimeout(timer),
    );
    if (measurement) {
      process.stdout.write(JSON.stringify({ waits, selections, foregroundBuilds }) + "\n");
      return;
    }
    expect(mocks.install).toHaveBeenCalledOnce();
    await expectMissing(warmed.state, "filter-ran");
    for (const [index, projection] of projections.entries()) {
      const session = sessions[index];
      assert(projection && session);
      const { workspaceDir } = projection;
      expect(await git(workspaceDir, "rev-parse", "HEAD")).toBe(session.commit);
      expect((await worktreeGit.runGit(workspaceDir, ["cat-file", "-e", prior])).code).not.toBe(0);
      expect(await read(workspaceDir, "source.ts")).toBe(
        index === 0 ? "local edit\n" : "export const version = 'updated';\n",
      );
      if (index === 2) {
        expect(await read(workspaceDir, "packages/new/package.json")).toBe(
          '{"name":"new-local-package"}\n',
        );
      }
      expect(await read(workspaceDir, "pnpm-lock.yaml")).toBe(index >= 3 ? secondLock : firstLock);
      // Incompatible manifests or lockfiles still clone a ready generation; its dependencies
      // can predate the session's lockfile until the agent reinstalls.
      if (index >= 2) {
        await fs.access(path.join(workspaceDir, dependencyFile));
      } else {
        expect(await read(workspaceDir, dependencyFile)).toBe(firstLock);
      }
    }
  } finally {
    release.resolve();
    for (const result of await Promise.allSettled(chats)) {
      if (result.status === "fulfilled") {
        result.value?.[Symbol.dispose]();
      }
    }
    await preparation;
    if (!measurement) {
      await fs.rm(path.join(source, attributes), { force: true });
      await worktreeGit.runGit(source, ["config", "--unset", filterConfig]);
    }
    await git(remote, "update-ref", "refs/heads/main", prior);
    for (const canonical of worktrees) {
      await git(source, "worktree", "remove", "--force", canonical);
    }
    clearRuntimeConfigSnapshot();
  }
});

it("asks the container engine for the image only when a template can match", async ({ signal }) => {
  const warmed = prewarmFixture();
  const { templateRoot } = warmed;
  await fs.mkdir(templateRoot, { recursive: true });
  const select = () =>
    prepareLocalWorkspaceTemplate({
      source,
      repoRoot: source,
      baseCommit,
      temporaryRoot: templateRoot,
      templateRoot,
      env: warmed.env,
      sandbox,
      requestForAgent: "main",
      buildCacheInputs: [],
      guard: {
        signal,
        commitGuard: () => signal.throwIfAborted(),
        waitBudget: { remainingMs: 60_000 },
      },
    });
  mocks.identity.mockClear();
  expect(await select()).toBeUndefined();
  expect(mocks.identity).not.toHaveBeenCalled();

  mocks.identity.mockResolvedValueOnce(undefined);
  await warmed.prepare(signal);
  expect(mocks.install).not.toHaveBeenCalled();
  await warmed.prepare(signal);
  expect(mocks.install).toHaveBeenCalledOnce();

  mocks.identity.mockClear();
  const ready = await select();
  expect(ready?.record.sourceCommit).toBe(baseCommit);
  expect(mocks.identity).toHaveBeenCalledOnce();
  await ready?.record.release();
});

it("defers dependency builds while maintenance reports pressure", async ({ signal }) => {
  const warmed = prewarmFixture();
  await warmed.seed(signal);
  await prewarmLocalWorkspaceTemplates({
    getConfig: () => warmed.config,
    signal,
    shouldDefer: async () => true,
  });
  expect(mocks.install).not.toHaveBeenCalled();
});

it("does not build for a configured workspace without a recent managed create", async ({
  signal,
}) => {
  const warmed = prewarmFixture();
  await warmed.prepare(signal);
  expect(mocks.install).not.toHaveBeenCalled();
  await expectMissing(warmed.state, "worktree-projections");
});

it("joins background preparation through the allocation owner", async ({ signal }) => {
  const warmed = prewarmFixture();
  await warmed.seed(signal);
  const { waitForStart, release } = holdInstall();
  const preparation = warmed.prepare(signal);
  try {
    await waitForStart(preparation);
    const destination = path.join(warmed.templateRoot, "first-session");
    const selectedCommit = await git(source, "rev-parse", "HEAD");
    const cloning = warmed.clone("first-session", selectedCommit, signal);
    release.resolve();
    expect(await cloning).toMatchObject(
      await manifestWorker.captureWorkspaceManifestDocument({
        root: destination,
        baseCommit: selectedCommit,
        buildCacheInputs: new Set(),
        signal,
      }),
    );
    await preparation;
    expect(await read(destination, dependencyFile)).toBe(secondLock);
    expect(mocks.install).toHaveBeenCalledOnce();
    expect(await listTemplatesAsync(warmed.env)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "ready", sourceCommit: selectedCommit }),
      ]),
    );
  } finally {
    release.resolve();
    await preparation;
  }
});

it("prepares the current base of a previously sandboxed project with sandbox mode off", async ({
  signal,
}) => {
  const warmed = prewarmFixture();
  const { templateRoot } = warmed;
  await warmed.seed(signal);
  const priorUse = (await listTemplatesAsync(warmed.env))[0]!.lastUsedAt;
  warmed.config.agents = {
    entries: { main: { workspace: path.join(warmed.state, "unused"), sandbox: { mode: "off" } } },
  };
  await warmed.prepare(signal);
  expect(mocks.install).toHaveBeenCalledTimes(1);
  expect(
    (await listTemplatesAsync(warmed.env)).every((record) => record.lastUsedAt === priorUse),
  ).toBe(true);
  const expired = vi.spyOn(Date, "now").mockReturnValue(priorUse + 8 * 24 * 60 * 60 * 1000);
  mocks.backend.mockClear();
  try {
    await warmed.prepare(signal);
    expect(mocks.backend).not.toHaveBeenCalled();
    expect(
      (await listTemplatesAsync(warmed.env)).every((record) => record.lastUsedAt === priorUse),
    ).toBe(true);
  } finally {
    expired.mockRestore();
  }
  await warmed.prepare(signal);
  expect(
    (await listTemplatesAsync(warmed.env)).every((record) => record.lastUsedAt === priorUse),
  ).toBe(true);
  const commit = await git(source, "rev-parse", "HEAD");
  const phases = new Set<string>();
  await withDiagnosticsTimelineObserver(
    (name) => {
      phases.add(name);
    },
    () =>
      withWorktreePreparationTiming("sandbox", () => {
        markManagedWorktreePreparation();
        return warmed.clone("first-after-advance", commit, signal);
      }),
  );
  expect(phases).toContain("worktree.sandbox");
  expect(phases).not.toContain("worktree.sandbox.snapshot");
  expect(await read(path.join(templateRoot, "first-after-advance"), dependencyFile)).toBe(
    secondLock,
  );
  expect(mocks.install).toHaveBeenCalledTimes(1);
  expect(
    (await listTemplatesAsync(warmed.env)).some((record) => record.lastUsedAt > priorUse),
  ).toBe(true);
});

it.each([false, true])(
  "keeps prewarming reusable when only a retained commit is recent (canonical removed: %s)",
  async (removed) => {
    const signal = new AbortController().signal;
    const warmed = prewarmFixture();
    const usedAt = await warmed.seed(signal);
    await warmed.prepare(signal);
    const commit = await git(source, "rev-parse", "HEAD");
    const guard = { commitGuard: () => {} };
    for (const record of (await listTemplatesAsync(warmed.env)).filter((row) =>
      row.backend.startsWith("sandbox-"),
    )) {
      await markTemplateReadyAsync(warmed.env, record.id, 1, guard.commitGuard);
    }
    await warmed.clone("pinned-session", baseCommit, signal);
    const pinned = (await listTemplatesAsync(warmed.env)).find(
      (record) => record.backend.startsWith("sandbox-") && record.sourceCommit === baseCommit,
    )!;
    const collect = () => collectWorktreeTemplates(warmed.env, Date.now() - IDLE_GC_MS, guard);
    if (removed) {
      await collect();
      expect(
        (await listTemplatesAsync(warmed.env))
          .filter((record) => record.backend.startsWith("sandbox-"))
          .map((record) => record.id),
      ).toEqual([pinned.id]);
    }
    mocks.install.mockClear();
    await warmed.prepare(signal);
    await collect();
    expect(await listTemplatesAsync(warmed.env)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceCommit: commit, lastUsedAt: usedAt }),
      ]),
    );
    await warmed.prepare(signal);
    expect(mocks.install).toHaveBeenCalledTimes(removed ? 1 : 0);
  },
);

it.each(["shutdown", "config", "base advance"])(
  "settles a background install after %s",
  async (reason) => {
    const warmed = prewarmFixture();
    let config = warmed.config;
    const builtCommit = await git(source, "rev-parse", "HEAD");
    const controller = new AbortController();
    await warmed.seed(controller.signal);
    const { waitForStart, release } = holdInstall();
    let settled = false;
    const preparation = prewarmLocalWorkspaceTemplates({
      getConfig: () => config,
      signal: controller.signal,
    }).then(() => {
      settled = true;
    });
    try {
      const signal = await waitForStart(preparation);
      if (reason === "shutdown") {
        controller.abort();
      } else if (reason === "config") {
        config = { ...config, worktreeAcceleration: false };
      } else {
        const remote = await git(source, "remote", "get-url", "origin");
        const next = await git(
          remote,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          "HEAD",
          "-m",
          "newer default",
        );
        await git(remote, "update-ref", "refs/heads/main", next);
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
        try {
          expect((await resolveWorktreeBase(source)).commit).toBe(next);
        } finally {
          clock.mockRestore();
        }
      }
      expect(signal.aborted).toBe(reason === "shutdown");
      await Promise.resolve();
      expect(settled).toBe(false);
      release.resolve();
      await preparation;
      const sandboxTemplates = (await listTemplatesAsync(warmed.env)).filter(
        (row) => row.backend === "sandbox-btrfs",
      );
      // An abandoned build is discarded instead of being left preparing.
      expect(sandboxTemplates.filter((row) => row.status === "preparing")).toEqual([]);
      if (reason === "base advance") {
        expect(sandboxTemplates).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ sourceCommit: builtCommit, status: "ready" }),
          ]),
        );
      }
    } finally {
      controller.abort();
      release.resolve();
      await preparation;
    }
  },
);
