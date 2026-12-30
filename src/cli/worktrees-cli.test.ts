import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { WorktreeRecordNotFoundError } from "../agents/worktrees/errors.js";
import { WorktreeSourceInspectionTimeoutError } from "../agents/worktrees/repository-errors.js";
import { ManagedWorktreeService } from "../agents/worktrees/service.js";
import { makeWorktreeRecord } from "../agents/worktrees/service.test-support.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import { UnstagedWorkspacePathError } from "../gateway/worker-environments/local-workspace-checkpoint.js";
import { UnsafeWorkspaceManifestPathError } from "../gateway/worker-environments/workspace-manifest.js";
import { WorkspaceStageCurrentPathError } from "../gateway/worker-environments/workspace-result-inventory.js";
import { defaultRuntime } from "../runtime.js";
import { listAgentDatabaseAdmissionRefusals } from "../state/agent-database-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { formatCliFailureLines, formatCliJsonFailure } from "./failure-output.js";
import { registerWorktreesCli } from "./worktrees-cli.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetConfigRuntimeState();
});

async function run(args: string[]) {
  const program = new Command().name("openclaw").exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  registerWorktreesCli(program);
  return program.parseAsync(["worktrees", ...args], { from: "user" });
}
const admission = { signal: expect.any(AbortSignal), commitGuard: expect.any(Function) };
const owner = ManagedWorktreeService.prototype;
const muteOutput = (json = true) =>
  vi.spyOn(defaultRuntime, json ? "writeJson" : "log").mockImplementation(() => undefined);

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("worktrees cli", () => {
  it.each(["list", "create"] as const)(
    "escapes %s output but preserves raw JSON",
    async (command) => {
      const repoRoot = await fs.realpath(tempDirs.make("openclaw-terminal-worktree-"));
      const record = makeWorktreeRecord(
        command === "list" ? "/repo/café\x1b[31m\nforged" : repoRoot,
        "worktree-id",
        {
          path: "/state/café\x1b[31m\nforged\tpath\r\x00\x85",
          gcProtection: "preserved: nested-repository",
          cleanup: {
            state: "preserved",
            reason: "nested-repository",
            attempts: 1,
            nextAttemptAt: null,
          },
        },
      );
      if (command === "list") {
        vi.spyOn(owner, "list").mockResolvedValue([record]);
      } else {
        vi.spyOn(owner, "create").mockResolvedValue(record);
      }
      const args = command === "list" ? [command] : [command, repoRoot];
      const text = muteOutput(false);
      await run(args);
      if (command === "list") {
        const output = text.mock.calls.map(([line]) => String(line)).join("\n");
        expect(output).toContain("/repo/café\\nforged");
        expect(output).toContain(record.branch);
        expect(output).toContain("preserved:");
        expect(output.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
      } else {
        expect(text).toHaveBeenCalledWith("worktree-id\t/state/café\\nforged\\tpath\\r");
      }
      const json = muteOutput();
      await run([...args, "--json"]);
      expect(json).toHaveBeenCalledWith(command === "list" ? { worktrees: [record] } : record);
    },
  );
  it("explains a source timeout without assuming a chat session", async () => {
    const repo = tempDirs.make("worktree-create-");
    vi.spyOn(owner, "create").mockRejectedValue(new WorktreeSourceInspectionTimeoutError());
    const args = ["create", repo];
    const error = await run(args).catch((cause: unknown) => cause);
    const lines = formatCliFailureLines({
      title: "The CLI command failed.",
      error,
      argv: ["node", "openclaw", "worktrees", ...args],
      env: {},
    });
    const message =
      "OpenClaw timed out checking the worktree source after 30 seconds. Wait for disk activity to settle, then retry.";
    expect(formatCliJsonFailure(error).error.message).toBe(message);
    expect(lines).toEqual([message]);
  });
  it("passes explicit force permission to the removal owner", async () => {
    const remove = vi.spyOn(owner, "remove").mockResolvedValue({ removed: true });
    muteOutput(false);
    await run(["remove", "worktree-id", "--force"]);
    expect(remove).toHaveBeenCalledWith({
      id: "worktree-id",
      reason: "manual-delete",
      ...admission,
      allowSnapshotLoss: true,
      retryPreserved: undefined,
    });
  });
  it.each([false, true])(
    "reports preservation and retries only with the flag (JSON: %s)",
    async (json) => {
      const preserved = {
        state: "preserved",
        reason: "nested-repository",
        attempts: 1,
        nextAttemptAt: null,
      };
      const result = { removed: false, preserved };
      const remove = vi.spyOn(owner, "remove").mockResolvedValue(result);
      const output = muteOutput(json);
      const args = ["remove", "worktree-id", ...(json ? ["--json"] : [])];
      await expect(run(args)).rejects.toMatchObject({ code: 1 });
      expect(output).toHaveBeenCalledWith(
        json ? result : expect.stringContaining("nested-repository"),
      );
      remove.mockResolvedValue({ removed: true });
      await run([...args, "--retry-preserved"]);
      expect(remove).toHaveBeenLastCalledWith(expect.objectContaining({ retryPreserved: true }));
    },
  );
  it.each([false, true])(
    "shows filename recovery guidance without changing JSON (debug: %s)",
    async (debug) => {
      setRuntimeConfigSnapshot({}, {});
      vi.stubEnv("OPENCLAW_DEBUG", debug ? "1" : "");
      const manifestError = new UnsafeWorkspaceManifestPathError();
      const refusal = new UnstagedWorkspacePathError(
        "refs/openclaw/worker-results/fixture",
        new WorkspaceStageCurrentPathError(manifestError.message, { cause: manifestError }),
      );
      const originalMessage = formatCliJsonFailure(refusal).error.message;
      vi.spyOn(owner, "remove").mockRejectedValue(refusal);
      const error = await run(["remove", "worktree-id"]).catch((cause: unknown) => cause);
      const output = formatCliFailureLines({
        title: "The CLI command failed.",
        error,
        argv: ["node", "openclaw", "worktrees", "remove", "worktree-id"],
        env: {},
      }).join("\n");
      expect(output).toContain("Your pending changes are kept.");
      expect(output).toContain("Rename the unsupported entry");
      expect(output).toContain("Learn more: https://docs.openclaw.ai/concepts/managed-worktrees");
      expect(formatCliJsonFailure(error).error.message).toBe(originalMessage);
    },
  );
  it.each([
    ["remove", "--exact-state", "/missing-request", "--force"],
    ["remove", "--exact-state", "/missing-request", "--if-lossless"],
    ["remove", "--if-lossless", "--force"],
    ["remove", "--if-lossless", "--retry-preserved"],
    ["remove", "--owner-terminal-before", "1", "--force"],
    ["remove", "--owner-terminal-before", "1", "--retry-preserved"],
    ["remove", "--owner-terminal-before", "1", "--exact-state", "/missing-request"],
    ["remove", "--exact-state", "."],
    ["restore", "--recover-exact-state", "."],
    ["create", "--source-profile"],
  ])("rejects invalid %s requests before mutation", async (command, ...flags) => {
    const methods = ["remove", "removeIfLossless", "restore", "create"] as const;
    const mutations = methods.map((method) => vi.spyOn(owner, method));
    for (const content of flags.includes(".") ? [undefined, "{", "{}"] : [undefined]) {
      const file = path.join(tempDirs.make("openclaw-exact-state-"), "request.json");
      if (content !== undefined) {
        await fs.writeFile(file, content);
      }
      const args = flags.map((flag) => (flag === "." && content !== undefined ? file : flag));
      const error = flags.includes(".") ? /regular.*file/ : /with option|argument missing/;
      await expect(run([command, "worktree-id", ...args])).rejects.toThrow(error);
    }
    expect(mutations.some((spy) => spy.mock.calls.length)).toBe(false);
  });
  it.each([
    ["remove", "--exact-state"],
    ["restore", "--recover-exact-state"],
  ] as const)("rejects an empty %s request filename before mutation", async (command, flag) => {
    const mutate = vi.spyOn(owner, command).mockRejectedValue(new Error("Unexpected mutation"));
    await expect(run([command, "worktree-id", flag, ""])).rejects.toThrow(
      "Exact-state request filename must not be empty.",
    );
    expect(mutate).not.toHaveBeenCalled();
  });
  it("requires an exact pending commit and returns recovery's actual outcome", async () => {
    const snapshot = "a".repeat(40);
    const result: Awaited<ReturnType<ManagedWorktreeService["recoverRemoval"]>> = {
      removed: true,
      snapshotRef: "refs/openclaw/snapshots/worktree-id",
    };
    const recover = vi.spyOn(owner, "recoverRemoval").mockResolvedValue(result);
    const output = muteOutput();
    const recoverArgs = ["recover-removal", "worktree-id"];
    await expect(run(recoverArgs)).rejects.toThrow(/required option/);
    expect(recover).not.toHaveBeenCalled();
    await run([...recoverArgs, "--snapshot", snapshot, "--json"]);
    expect(recover).toHaveBeenCalledWith({ id: "worktree-id", snapshot, ...admission });
    expect(output).toHaveBeenCalledWith(result);
  });

  it.each(["1700000000100ms", "-1", "", "9007199254740993"])(
    "rejects the malformed --removed-at value %j before retiring a snapshot",
    async (removedAt) => {
      setRuntimeConfigSnapshot({}, {});
      const retire = vi.spyOn(owner, "retireSnapshot");
      const pending = run([
        "retire-snapshot",
        "worktree-id",
        ...Object.entries({
          "--expected-ref": "refs/openclaw/snapshots/worktree-id",
          "--expected-oid": "a".repeat(40),
          "--removed-at": removedAt,
          "--retained-ref": "refs/heads/main",
          "--retained-oid": "b".repeat(40),
        }).flatMap(([flag, value]) => [flag, value]),
      ]);
      await expect(pending).rejects.toThrow(
        "--removed-at must be a non-negative integer (epoch milliseconds).",
      );
      expect(retire).not.toHaveBeenCalled();
      expect(
        formatCliFailureLines({
          title: "The CLI command failed.",
          error: await pending.catch((cause: unknown) => cause),
          argv: ["node", "openclaw", "worktrees", "retire-snapshot"],
          env: {},
        }),
      ).toEqual([
        `--removed-at must be a non-negative integer (epoch milliseconds). Got: ${JSON.stringify(removedAt)}`,
      ]);
    },
  );

  it.each([
    [["gc", "--job", "", "--json"], "--job must not be empty."],
    [["remove", "nope"], "unknown active worktree: nope"],
    [["restore", "nope"], "worktree nope is not restorable"],
  ])("reports %j as %j", async (args, message) => {
    setRuntimeConfigSnapshot({}, {});
    const gc = vi.spyOn(owner, "gc").mockRejectedValue(new Error("Unexpected cleanup execution"));
    vi.spyOn(owner, "remove").mockRejectedValue(new WorktreeRecordNotFoundError(message));
    vi.spyOn(owner, "restore").mockRejectedValue(new WorktreeRecordNotFoundError(message));
    await expect(run(args)).rejects.toMatchObject({ humanOutput: message, machineOutput: message });
    expect(gc).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports cleanup and signals partial failure: %s", async (partial) => {
    setRuntimeConfigSnapshot({}, {});
    const result = {
      removed: partial ? ["removed"] : [],
      orphansDeleted: 0,
      snapshotsPruned: 0,
      outcome: partial ? ("partial" as const) : ("completed" as const),
      issues: partial
        ? [
            {
              id: "retained",
              stage: "idle" as const,
              outcome: "failed" as const,
              reason: "cleanup-failed: repository unavailable",
            },
          ]
        : [],
      issueCount: partial ? 1 : 0,
      eligibleCount: partial ? 2 : 0,
      deferredCount: 0,
      failedCount: partial ? 1 : 0,
      protectedCount: 0,
      protectionReasons: {},
      orphansRetired: 0,
      retiredCheckoutPaths: [],
      limitsSatisfied: !partial,
    };
    const gc = vi.spyOn(owner, "gc").mockResolvedValue(result);
    const output = muteOutput(partial);
    const pending = run(["gc", ...(partial ? ["--json", "--retry-deferred"] : [])]);
    if (partial) {
      await expect(pending).rejects.toThrow();
      expect(output).toHaveBeenCalledWith(result);
    } else {
      await pending;
      expect(output).toHaveBeenCalledWith(expect.stringContaining("cleanup completed: removed 0"));
    }
    expect(gc).toHaveBeenCalledWith(
      expect.objectContaining({
        ...admission,
        retryDeferred: partial,
        readOwnerState: expect.any(Function),
      }),
    );
  });
});

it.each(["foreign", "unreadable"])(
  "looks for %s agent databases before cleanup without a Gateway",
  async (kind) => {
    const stateDir = await fs.realpath(tempDirs.make("openclaw-worktree-gc-refused-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const database = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "writer", path: database });
    openOpenClawAgentDatabase({ agentId: "main" });
    await closeOpenClawAgentDatabasesAsync(stateDir);
    if (kind === "unreadable") {
      await fs.rm(path.dirname(database), { recursive: true });
      await fs.symlink("agent", path.dirname(database));
    }
    const cfg = { agents: { entries: { main: {}, former: {} } } };
    setRuntimeConfigSnapshot(cfg, cfg);
    let refused: ReturnType<typeof listAgentDatabaseAdmissionRefusals> = [];
    vi.spyOn(owner, "gc").mockImplementation(async () => {
      refused = listAgentDatabaseAdmissionRefusals();
      throw new Error("stop after inspection");
    });
    await expect(run(["gc", "--json"])).rejects.toThrow("stop after inspection");
    expect(refused).toMatchObject([
      kind === "foreign"
        ? { agentId: "former", code: "agent-database-ownership-mismatch" }
        : {
            agentId: "unknown",
            code: "agent-database-inspection-failed",
            reason: expect.stringContaining(database),
          },
    ]);
    await closeOpenClawStateDatabaseAsync();
  },
);

it("keeps an earlier failure reason out of ordinary lossless removal output", async () => {
  const record = makeWorktreeRecord("/repo", "worktree-id", {
    runEndCleanup: { outcome: "failed", at: 1, reason: "earlier failure" },
  });
  vi.spyOn(owner, "removeIfLossless").mockImplementation(async function (
    this: ManagedWorktreeService,
  ) {
    vi.spyOn(this, "listRegistryRecords").mockResolvedValue([record]);
    return false;
  });
  const text = muteOutput(false);
  await run(["remove", "worktree-id", "--if-lossless"]);
  expect(text).toHaveBeenCalledWith("Retained worktree-id: failed.");
});

it("reports this attempt's kept reason in ordinary lossless removal output", async () => {
  const stored = { outcome: "retained-busy" as const, at: 3 };
  vi.spyOn(owner, "removeIfLossless").mockImplementation(async function (
    this: ManagedWorktreeService,
    _id,
    options,
  ) {
    const record = makeWorktreeRecord("/repo", "worktree-id", { runEndCleanup: stored });
    vi.spyOn(this, "listRegistryRecords").mockResolvedValue([record]);
    options?.onCleanup?.({ ...stored, reason: "Workspace integration is pending" });
    return false;
  });
  const text = muteOutput(false);
  await run(["remove", "worktree-id", "--if-lossless"]);
  expect(text).toHaveBeenCalledWith("Retained worktree-id: Workspace integration is pending.");
});

it("passes conditional owner cleanup and reports this attempt's retention", async () => {
  const cleanup = { outcome: "retained-busy" as const, at: 2, reason: "owner resumed" };
  const remove = vi.spyOn(owner, "removeIfLossless").mockImplementation(async (_id, options) => {
    options?.onCleanup?.(cleanup);
    return false;
  });
  const output = muteOutput();
  await run(["remove", "worktree-id", "--owner-terminal-before", "1", "--json"]);
  expect(remove).toHaveBeenCalledWith("worktree-id", {
    ...admission,
    ownerCleanup: { terminalBefore: 1 },
    onCleanup: expect.any(Function),
  });
  expect(output).toHaveBeenCalledWith({ removed: false, cleanup });
  const text = muteOutput(false);
  await run(["remove", "worktree-id", "--owner-terminal-before", "1"]);
  expect(text).toHaveBeenCalledWith("Retained worktree-id: owner resumed.");
});

it.each(["1700000000100ms", "-1", "", "9007199254740993", String(Date.now())])(
  "rejects unsafe owner cutoff %j before mutation",
  async (cutoff) => {
    const remove = vi.spyOn(owner, "removeIfLossless");
    await expect(run(["remove", "worktree-id", "--owner-terminal-before", cutoff])).rejects.toThrow(
      "at least 24 hours ago",
    );
    expect(remove).not.toHaveBeenCalled();
  },
);
