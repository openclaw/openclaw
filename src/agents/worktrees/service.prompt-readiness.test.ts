import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as commandRunner from "../../process/exec-runner.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { useInProcessWorktreeCapacityTransport } from "./capacity.test-support.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import { createCopyWorktreeBackend } from "./filesystem-backend.test-support.js";
import { nativeWorktreeFilesystem } from "./filesystem-native.js";
import { git } from "./git-fixture.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";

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
      expect(await git(facts.path, "symbolic-ref", "HEAD")).toBe(
        "refs/heads/openclaw/prompt-clone",
      );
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
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("\nlocked");
    expect(onPromptReady).toHaveBeenCalledOnce();
  },
);

it("protects the registration while Git fallback rebuilds the marker", async () => {
  await service.create({ repoRoot: repo, name: "warm", baseRef: "HEAD" });
  const backend = createCopyWorktreeBackend();
  let failedPath: string | undefined;
  backend.cloneTemplate = async (_source, destination) => {
    failedPath = destination;
    throw new Error("template clone failed");
  };
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
  let pruned = false;
  const remove = nativeWorktreeFilesystem.remove;
  vi.spyOn(nativeWorktreeFilesystem, "remove").mockImplementation(async (target, options) => {
    await remove(target, options);
    if (target === failedPath) {
      await git(repo, "worktree", "prune", "--expire", "now");
      pruned = true;
    }
  });

  const created = await service.create({ repoRoot: repo, name: "fallback", baseRef: "HEAD" });
  expect(pruned).toBe(true);
  expect(await git(created.path, "symbolic-ref", "HEAD")).toBe("refs/heads/openclaw/fallback");
  expect(await git(created.path, "status", "--porcelain")).toBe("");
  expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("\nlocked");
});
