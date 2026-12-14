import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as gitExec from "../../infra/git-exec.js";
import * as commands from "../../process/exec.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import { createCopyWorktreeBackend } from "./filesystem-backend.test-support.js";
import { git, gitIdentity } from "./git-fixture.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import { listTemplatesAsync, readTemplateAsync } from "./template-registry-async.js";

vi.mock("./filesystem-backend.js", () => ({ detectWorktreeFilesystemBackend: vi.fn() }));
const sessionDirs = useSessionStoreTempDirs(afterAll, "source-only-filters-");
afterEach(() => {
  vi.restoreAllMocks();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});
const initialize = useManagedWorktreeTestRepository();
let root: string,
  repo: string,
  globalConfig: string,
  marker: string,
  script: string,
  service: ManagedWorktreeService,
  backend: ReturnType<typeof createCopyWorktreeBackend>;
beforeEach(async () => {
  root = sessionDirs.make();
  globalConfig = path.join(root, "global-config");
  await fs.writeFile(globalConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_SYSTEM", os.devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_PARAMETERS", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  setRuntimeConfigSnapshot({}, {});
  repo = await initialize(root);
  marker = path.join(root, "host-marker");
  script = path.join(root, "filter.cjs");
  await fs.writeFile(
    script,
    'const fs = require("node:fs"); fs.appendFileSync(process.argv[2], "executed\\n"); if (process.argv[3] === "process") process.exit(1); process.stdout.write(fs.readFileSync(0));',
  );
  await fs.mkdir(path.join(repo, ".openclaw"));
  await fs.writeFile(
    path.join(repo, ".openclaw/worktree-setup.sh"),
    `#!/bin/sh\nprintf executed >> "${marker}"\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(repo, ".gitattributes"), "README.md filter=late\n");
  await git(repo, "add", ".gitattributes");
  await git(repo, "commit", "-qm", "filter attributes");
  backend = createCopyWorktreeBackend();
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
  service = new ManagedWorktreeService({ getConfig: () => ({}) });
});

async function createSourceOnly(name: string, sessionId?: string) {
  const created = await service.create({
    repoRoot: repo,
    name,
    baseRef: "HEAD",
    ownerKind: "session",
    ownerId: `agent:main:${name}`,
    runSetupScript: false,
    provisionIgnoredFiles: false,
  });
  if (sessionId) {
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: created.ownerId! },
      {
        sessionId,
        updatedAt: Date.now(),
        sandbox: "required",
        worktree: { id: created.id, branch: created.branch, repoRoot: repo },
      },
    );
  }
  return created;
}

async function configure(scope: string, kind: string, cwd: string) {
  const command = `"${process.execPath}" "${script}" "${marker}" ${kind}`;
  if (scope === "worktree") {
    await git(repo, "config", "extensions.worktreeConfig", "true");
    await git(cwd, "config", "--worktree", `filter.late.${kind}`, command);
  } else if (scope === "include") {
    const included = path.join(root, "included-config");
    await fs.writeFile(included, "");
    await git(repo, "config", "--file", globalConfig, "include.path", included);
    await git(repo, "config", "--file", included, `filter.late.${kind}`, command);
  } else {
    await git(repo, "config", `filter.late.${kind}`, command);
  }
}

async function embedFilteredRepository() {
  const embedded = path.join(repo, "embedded");
  await git(repo, "init", "--template=", "-b", "main", embedded);
  await fs.writeFile(path.join(embedded, "notes.txt"), "notes\n");
  await git(embedded, "add", "notes.txt");
  await git(embedded, ...gitIdentity, "commit", "-qm", "embedded");
  await git(repo, "config", "--file", ".gitmodules", "submodule.embedded.path", "embedded");
  await git(repo, "config", "--file", ".gitmodules", "submodule.embedded.url", "./embedded");
  await git(repo, "config", "--file", ".gitmodules", "submodule.embedded.ignore", "none");
  await git(repo, "add", ".openclaw", ".gitmodules", "embedded");
  await git(repo, "commit", "-qm", "gitlink");
  await git(
    embedded,
    "config",
    "filter.late.clean",
    `"${process.execPath}" "${script}" "${marker}" clean`,
  );
  await fs.mkdir(path.join(embedded, ".git/info"), { recursive: true });
  await fs.writeFile(path.join(embedded, ".git/info/attributes"), "* filter=late\n");
  await fs.utimes(path.join(embedded, "notes.txt"), new Date(0), new Date(0));
  return embedded;
}

it.each(["sha1", "sha256"])(
  "keeps source-only object writes in %s storage without requiring a HEAD commit",
  async (format) => {
    const empty = path.join(root, `empty-${format}`);
    await git(root, "init", "--template=", `--object-format=${format}`, empty);
    await fs.writeFile(path.join(empty, "source.txt"), "source-only object\n");
    const expected = await git(empty, "hash-object", "source.txt");
    const oid = await withWorktreeGitConfig(empty, true, {}, (policy) =>
      policy.require(empty, ["hash-object", "-w", "source.txt"]),
    );
    expect(oid).toBe(expected);
    expect(await git(empty, "cat-file", "blob", oid)).toBe("source-only object");
    await expect(git(empty, "rev-parse", "--verify", "HEAD")).rejects.toThrow();
  },
);

it("keeps source-only clones away from an inherited external Git index", async () => {
  const externalIndex = path.join(root, "external-index");
  vi.stubEnv("GIT_INDEX_FILE", externalIndex);
  await git(repo, "read-tree", "HEAD");
  const originalIndex = await fs.readFile(externalIndex);

  const created = await createSourceOnly("external-index");
  expect(backend.createTemplate).not.toHaveBeenCalled();
  expect(await fs.readFile(externalIndex)).toEqual(originalIndex);
  vi.stubEnv("GIT_INDEX_FILE", undefined);
  expect(await git(created.path, "status", "--porcelain")).toBe("");
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
});

it("keeps ordinary and source-only templates warm when their callers interleave", async () => {
  for (const [index, sourceOnly] of [false, true, false, true].entries()) {
    const created = await service.create({
      repoRoot: repo,
      name: `interleaved-${index}`,
      baseRef: "HEAD",
      runSetupScript: false,
      provisionIgnoredFiles: !sourceOnly,
    });
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    expect(await git(created.path, "status", "--porcelain")).toBe("");
    await fs.writeFile(path.join(created.path, "README.md"), `task ${index}\n`);
  }
  expect(backend.createTemplate).toHaveBeenCalledTimes(2);
});

it("reuses and refreshes source-only templates without running host filters", async () => {
  await configure("repository", "smudge", repo);
  const first = await createSourceOnly("template-first");
  const [original] = await listTemplatesAsync(process.env);
  expect(original?.status).toBe("ready");
  await fs.writeFile(path.join(first.path, "README.md"), "independent edit\n");
  const second = await createSourceOnly("template-second");
  expect(await fs.readFile(path.join(second.path, "README.md"), "utf8")).toBe("base\n");
  expect(backend.createTemplate).toHaveBeenCalledTimes(1);
  expect(backend.cloneTemplate).toHaveBeenCalledTimes(2);
  expect((await readTemplateAsync(process.env, original!.cacheKey))?.id).toBe(original?.id);

  await git(repo, "config", "core.autocrlf", "true");
  const policy = await createSourceOnly("template-policy");
  expect(await fs.readFile(path.join(policy.path, "README.md"), "utf8")).toBe("base\r\n");
  expect(backend.createTemplate).toHaveBeenCalledTimes(2);
  const policyTemplate = await readTemplateAsync(process.env, original!.cacheKey);
  expect(policyTemplate?.status).toBe("ready");
  expect(policyTemplate?.id).not.toBe(original?.id);

  await fs.writeFile(path.join(repo, "README.md"), "new revision\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-qm", "advance source template");
  const third = await createSourceOnly("template-third");
  expect(await fs.readFile(path.join(third.path, "README.md"), "utf8")).toBe("new revision\r\n");
  expect(backend.createTemplate).toHaveBeenCalledTimes(2);
  expect(backend.cloneTemplate).toHaveBeenCalledTimes(5); // Refresh stages an independent generation.
  expect((await readTemplateAsync(process.env, original!.cacheKey))?.id).not.toBe(
    policyTemplate?.id,
  );
  expect(await fs.readFile(path.join(policyTemplate!.path, "README.md"), "utf8")).toBe("base\r\n");
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  ["repository", "smudge"],
  ["worktree", "process"],
])(
  "does not execute a late %s %s filter during source-only materialization",
  async (scope, kind) => {
    await expect(
      git(repo, "config", "--includes", "--get-regexp", "^filter\\."),
    ).rejects.toMatchObject({ code: 1 });
    const run = commands.runCommandWithTimeout;
    let injected = false;
    vi.spyOn(commands, "runCommandWithTimeout").mockImplementation(async (...args) => {
      const argv = args[0];
      if (
        !injected &&
        argv[0] === "git" &&
        ((argv.includes("read-tree") && argv.includes("-u")) ||
          (argv.includes("worktree") && argv.includes("add") && !argv.includes("--no-checkout")))
      ) {
        injected = true;
        await configure(scope, kind, argv[argv.indexOf("-C") + 1]!);
      }
      return await run(...args);
    });
    const created = await createSourceOnly("guest");
    expect(injected).toBe(true);
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(created.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${created.branch}`);
    expect(await git(created.path, "rev-parse", "--git-common-dir")).toBe(
      await git(repo, "rev-parse", "--absolute-git-dir"),
    );
    const replayed = await createSourceOnly("guest");
    expect(replayed.id).toBe(created.id);
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("fast-forwards the source default without executing clean or smudge filters", async () => {
  await git(repo, "add", ".openclaw");
  await git(repo, "commit", "-qm", "source setup");
  await fs.writeFile(path.join(repo, "README.md"), "remote update\n");
  await git(repo, "add", "README.md");
  const tree = await git(repo, "write-tree");
  await fs.writeFile(path.join(repo, "README.md"), "base\n");
  await git(repo, "add", "README.md");
  const commit = await git(repo, "commit-tree", tree, "-p", "HEAD", "-m", "remote update");
  await git(repo, "push", "origin", `${commit}:refs/heads/main`);
  await git(path.join(root, "remote.git"), "symbolic-ref", "HEAD", "refs/heads/main");
  await configure("repository", "clean", repo);
  await configure("repository", "smudge", repo);
  // Force status to examine file contents instead of reusing its index stat cache.
  await fs.writeFile(path.join(repo, "README.md"), "base\n");

  const created = await service.create({
    repoRoot: repo,
    name: "fresh-guest",
    ownerKind: "session",
    ownerId: "agent:main:fresh-guest",
    runSetupScript: false,
    provisionIgnoredFiles: false,
  });

  expect(await git(repo, "rev-parse", "HEAD")).toBe(commit);
  expect(await fs.readFile(path.join(repo, "README.md"), "utf8")).toBe("remote update\n");
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("remote update\n");
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

it("creates a child from the remote default while preserving a populated source submodule", async () => {
  const embedded = await embedFilteredRepository();
  const previous = await git(repo, "rev-parse", "HEAD");
  const commit = await git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote update");
  await git(repo, "push", "origin", `${commit}:refs/heads/main`);
  await git(path.join(root, "remote.git"), "symbolic-ref", "HEAD", "refs/heads/main");

  const created = await service.create({
    repoRoot: repo,
    name: "submodule-guest",
    ownerKind: "session",
    ownerId: "agent:main:submodule-guest",
    runSetupScript: false,
    provisionIgnoredFiles: false,
  });

  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(repo, "rev-parse", "HEAD")).toBe(previous);
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(commit);
  expect(await fs.readFile(path.join(embedded, "notes.txt"), "utf8")).toBe("notes\n");
  await fs.utimes(path.join(embedded, "notes.txt"), new Date(1000), new Date(1000));
  await git(repo, "status", "--porcelain");
  expect(await fs.readFile(marker, "utf8")).toContain("executed");
});

it("compares submodule commits without running nested filters or staging through them", async () => {
  const embedded = await embedFilteredRepository();
  await withWorktreeGitConfig(repo, true, {}, async (policy) => {
    let timestamp = 1;
    for (const args of [
      ["status", "--porcelain", "--untracked-files=all"],
      ["-c", "core.checkStat=default", "--no-optional-locks", "status", "--porcelain=v1", "-z"],
      ["diff-files", "--name-only"],
      ["diff-index", "--name-only", "HEAD", "--"],
      ["diff", "--name-only", "HEAD"],
    ]) {
      for (const run of [policy.run, policy.worker.text, policy.worker.buffered]) {
        await fs.utimes(path.join(embedded, "notes.txt"), timestamp, timestamp);
        timestamp++;
        const result = await run(repo, args);
        expect(result.code).toBe(0);
        await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
    const env = { GIT_INDEX_FILE: path.join(root, "staging-index") };
    await policy.require(repo, ["read-tree", "HEAD"], { env });
    await expect(policy.require(repo, ["add", "-A"], { env })).rejects.toThrow(/submodule/i);
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await policy.require(repo, ["update-index", "--force-remove", "--", "embedded"], { env });
    await policy.require(repo, ["add", "--", "README.md"], { env });
    await expect(policy.require(repo, ["add", "--", "embedded"], { env })).rejects.toThrow(
      /submodule/i,
    );
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await git(embedded, ...gitIdentity, "commit", "-qm", "moved", "--allow-empty");
    expect(await policy.require(repo, ["status", "--porcelain", "--untracked-files=no"])).toBe(
      "M embedded",
    );
  });
});

it.skipIf(process.platform === "win32")(
  "reads signed commit age without running the host signature verifier",
  async () => {
    const unsigned = await git(repo, "cat-file", "commit", "HEAD");
    const signed = unsigned.replace(
      "\n\n",
      "\ngpgsig -----BEGIN PGP SIGNATURE-----\n test-only\n -----END PGP SIGNATURE-----\n\n",
    );
    const objectFile = path.join(root, "signed-commit");
    await fs.writeFile(objectFile, signed);
    const commit = await git(repo, "hash-object", "-t", "commit", "-w", objectFile);
    const verifier = path.join(root, "verify-signature");
    await fs.writeFile(
      verifier,
      `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(marker)}, "verified\\n");\n`,
      { mode: 0o755 },
    );
    await git(repo, "config", "log.showSignature", "true");
    await git(repo, "config", "gpg.program", verifier);
    // Prove the configured verifier is executable before exercising creation.
    await git(repo, "show", "-s", "--format=%ct", commit);
    expect(await fs.readFile(marker, "utf8")).toContain("verified");
    await fs.unlink(marker);

    await service.create({
      repoRoot: repo,
      name: "signed",
      baseRef: commit,
      runSetupScript: false,
      provisionIgnoredFiles: false,
    });
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("archives before first execution and restores without running late clean/smudge programs", async () => {
  const created = await createSourceOnly("before-run", "first-run-not-admitted");
  const ignore = path.join(root, "global-ignore");
  await fs.writeFile(ignore, "private.secret\n");
  await git(repo, "config", "--file", globalConfig, "core.excludesFile", ignore);
  await fs.writeFile(path.join(created.path, "private.secret"), "must not enter snapshot");
  await configure("include", "clean", created.path);
  await fs.writeFile(path.join(created.path, "README.md"), "accepted before first run\n");
  const originalHead = await git(created.path, "rev-parse", "HEAD");
  const removed = await service.remove({ id: created.id, reason: "archive-before-run" });
  expect(removed.removed).toBe(true);
  expect(await git(repo, "ls-tree", "-r", "--name-only", removed.snapshotRef!)).not.toContain(
    "private.secret",
  );
  await configure("repository", "smudge", repo);
  const restored = await service.restore({ id: created.id });
  expect(await fs.readFile(path.join(restored.path, "README.md"), "utf8")).toBe(
    "accepted before first run\n",
  );
  expect(await git(restored.path, "rev-parse", "HEAD")).toBe(originalHead);
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not execute a clean filter inserted after publication preflight", async () => {
  const { captureGitHubPublicationWorkspaceSnapshot } =
    await import("../../gateway/github-publication-git-transport.js");
  const created = await createSourceOnly("publication", "publication");
  await fs.writeFile(path.join(created.path, "README.md"), "changed for publication\n");
  const head = await git(created.path, "rev-parse", "HEAD");
  const index = path.resolve(
    created.path,
    await git(created.path, "rev-parse", "--git-path", "index"),
  );
  const before = await fs.readFile(index);
  const run = commands.runCommandBuffered;
  let injected = false;
  vi.spyOn(commands, "runCommandBuffered").mockImplementation(async (...args) => {
    if (!injected && args[0][0] === "git" && args[0].includes("add") && args[0].includes("-A")) {
      injected = true;
      await configure("repository", "clean", created.path);
    }
    return await run(...args);
  });
  await expect(captureGitHubPublicationWorkspaceSnapshot({ cwd: created.path })).rejects.toThrow(
    /filter/i,
  );
  expect(injected).toBe(true);
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(index)).toEqual(before);
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(head);
});

it("keeps native lossless removal checks when a late file appears with filters configured", async () => {
  await git(repo, "push", "origin", "main");
  const created = await createSourceOnly("lossless", "lossless");
  await configure("repository", "clean", created.path);
  await fs.utimes(path.join(created.path, "README.md"), new Date(0), new Date(0));
  const run = gitExec.executeGitCommand;
  const removals: string[][] = [];
  vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
    if (args[0] === "worktree" && args[1] === "remove") {
      removals.push(args);
      await fs.writeFile(path.join(created.path, "late.txt"), "preserved user bytes");
    }
    return await run(cwd, args, options);
  });
  await expect(service.removeIfLossless(created.id)).rejects.toThrow();
  expect(await fs.readFile(path.join(created.path, "late.txt"), "utf8")).toBe(
    "preserved user bytes",
  );
  expect(removals).toHaveLength(1);
  expect(removals[0]).not.toContain("--force");
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
