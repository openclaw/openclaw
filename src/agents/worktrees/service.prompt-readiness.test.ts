import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as commandRunner from "../../process/exec-runner.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { useInProcessWorktreeCapacityTransport } from "./capacity.test-support.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import { createCopyWorktreeBackend } from "./filesystem-backend.test-support.js";
import { git } from "./git-fixture.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";

// Native cloning is the only substituted boundary; Git and publication use their real owners.
vi.mock("./filesystem-backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./filesystem-backend.js")>()),
  detectWorktreeFilesystemBackend: vi.fn(),
}));

const initializeRepository = useManagedWorktreeTestRepository();
const roots = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
let repo: string;
let service: ManagedWorktreeService;
beforeEach(async () => {
  useInProcessWorktreeCapacityTransport();
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
  const root = roots.make("worktree-prompt-clone-");
  repo = await initializeRepository(root);
  vi.mocked(detectWorktreeFilesystemBackend)
    .mockReset()
    .mockResolvedValue(createCopyWorktreeBackend());
  service = new ManagedWorktreeService({
    env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
    getConfig: () => ({}),
  });
});

it.each(["ready", "consumer-rejection", "index-failure"])(
  "publishes cloned prompt files before index finalization (%s)",
  async (outcome) => {
    await service.create({ repoRoot: repo, name: "prompt-template", baseRef: "HEAD" });
    const backend = createCopyWorktreeBackend();
    const clone = backend.cloneTemplate;
    backend.cloneTemplate = async (...args) => {
      await git(repo, "worktree", "prune", "--expire", "now");
      await clone(...args);
    };
    vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
    let promptPath: string | undefined;
    let refreshedAfterPrompt = false;
    const run = commandRunner.runCommandWithTimeout;
    vi.spyOn(commandRunner, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      if (argv.includes("update-index") && argv.includes("--refresh")) {
        refreshedAfterPrompt = promptPath !== undefined;
        if (outcome === "index-failure") {
          throw new Error("index finalization failed");
        }
      }
      return await run(argv, options);
    });
    const onPromptReady = vi.fn(async (facts: { path: string; commit: string }) => {
      promptPath = facts.path;
      expect(await fs.readFile(path.join(facts.path, "README.md"), "utf8")).toBe("base\n");
      expect(await git(facts.path, "rev-parse", "HEAD")).toBe(facts.commit);
      if (outcome === "consumer-rejection") {
        throw new Error("prompt consumer canceled");
      }
    });
    const creation = service.create({
      repoRoot: repo,
      name: "prompt-clone",
      baseRef: "HEAD",
      onPromptReady,
    });
    if (outcome !== "ready") {
      await expect(creation).rejects.toThrow(
        outcome === "consumer-rejection" ? "prompt consumer canceled" : "index finalization failed",
      );
      expect(promptPath).toBeDefined();
      await expect(fs.access(promptPath!)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await git(repo, "branch", "--list", "openclaw/prompt-clone")).toBe("");
      expect(refreshedAfterPrompt).toBe(outcome === "index-failure");
    } else {
      const created = await creation;
      expect(created.path).toBe(promptPath);
      expect(refreshedAfterPrompt).toBe(true);
      expect(await git(created.path, "status", "--porcelain")).toBe("");
    }
    expect(clone).toHaveBeenCalled();
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("\nlocked");
    expect(onPromptReady).toHaveBeenCalledOnce();
  },
);

it("preserves a replaced marker when an interrupted clone loses ownership", async () => {
  await service.create({ repoRoot: repo, name: "seed", baseRef: "HEAD" });
  const backend = createCopyWorktreeBackend();
  let target = "";
  backend.cloneTemplate = async (_source, destination) => {
    target = destination;
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, ".git"), "gitdir: unrelated\n");
    throw new Error("interrupted");
  };
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
  await expect(service.create({ repoRoot: repo, name: "race", baseRef: "HEAD" })).rejects.toThrow(
    /changed|preserve/i,
  );
  expect(await fs.readFile(path.join(target, ".git"), "utf8")).toBe("gitdir: unrelated\n");
});

it.skipIf(process.platform === "win32")(
  "leaves checkout to Git when a configured filter transforms a tracked file",
  async () => {
    await git(repo, "config", "filter.example.smudge", "tr a-z A-Z");
    await fs.writeFile(path.join(repo, ".gitattributes"), "README.md filter=example\n");
    await git(repo, "add", ".gitattributes");
    await git(repo, "commit", "-m", "use checkout filter");
    const created = await service.create({ repoRoot: repo, name: "filtered", baseRef: "HEAD" });
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("BASE\n");
  },
);

it("uses Git's selected commit after the template base advances", async () => {
  await service.create({ repoRoot: repo, name: "old-template", baseRef: "HEAD" });
  await fs.writeFile(path.join(repo, "README.md"), "new revision\n");
  await git(repo, "commit", "-am", "advance the requested base");
  const head = await git(repo, "rev-parse", "HEAD");
  const created = await service.create({ repoRoot: repo, name: "new-revision", baseRef: "HEAD" });
  expect(await git(created.path, "rev-parse", "HEAD")).toBe(head);
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("new revision\n");
});
