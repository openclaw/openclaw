import { realpathSync, statSync } from "node:fs";
import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Option, type Command } from "commander";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  getTerminalTableWidth,
  renderTerminalSafeTable,
} from "../../packages/terminal-core/src/table.js";
import type { ManagedWorktreeService } from "../agents/worktrees/service.js";
import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeGcResult,
  ManagedWorktreeGcReceipt,
  ManagedWorktreeRecord,
  ManagedWorktreeRunEndCleanup,
  RemoveManagedWorktreeResult,
} from "../agents/worktrees/types.js";
import type { OpenClawConfig } from "../config/types.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { defaultRuntime } from "../runtime.js";
import { ExpectedCliError, throwExpectedCliError } from "./expected-cli-error.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

type JsonOption = { json?: boolean };

function mutateWorktree<T>(
  method: string,
  capability: string,
  input: Record<string, unknown>,
  run: (
    service: ManagedWorktreeService,
    guard: Pick<CreateManagedWorktreeParams, "signal" | "commitGuard">,
    config: OpenClawConfig,
  ) => Promise<T>,
): Promise<T> {
  return runWithLocalStateOwner({
    method,
    params: input,
    target: typeof input.id === "string" ? input.id : "managed worktrees",
    requiredCapabilities: [capability],
    recoveryCommand: "openclaw worktrees list --json",
    runLocal: async ({ env, config, signal, assertCurrent }) => {
      const { ManagedWorktreeService } = await import("../agents/worktrees/service.js");
      assertCurrent();
      return run(
        new ManagedWorktreeService({ env, getConfig: () => config }),
        { signal, commitGuard: assertCurrent },
        config,
      );
    },
  }).catch(async (error: unknown) => {
    const { WorktreeRecordNotFoundError } = await import("../agents/worktrees/errors.js");
    if (error instanceof WorktreeRecordNotFoundError) {
      throwExpectedCliError(error.message);
    }
    if (method === "worktrees.remove") {
      const { UnstagedWorkspacePathError } =
        await import("../gateway/worker-environments/local-workspace-checkpoint.js");
      const { isGatewayClientRequestError } = await import("../gateway/call.js");
      const remote = collectNestedErrorCandidates(error).find(isGatewayClientRequestError);
      if (
        error instanceof UnstagedWorkspacePathError ||
        (isRecord(remote?.details) && remote.details.code === "WORKSPACE_STAGE_CURRENT_PATH_UNSAFE")
      ) {
        const { formatCliJsonFailure } = await import("./failure-output.js");
        const message = formatCliJsonFailure(error).error.message;
        throw new ExpectedCliError({
          message,
          humanOutput:
            "A file or folder name prevents removal. Your pending changes are kept.\n" +
            "Rename the unsupported entry in the workspace, then retry removal.\n" +
            "Learn more: https://docs.openclaw.ai/concepts/managed-worktrees#snapshots-cleanup-and-restore",
          machineOutput: message,
          cause: error,
        });
      }
    }
    throw error;
  });
}

async function readExactStateRequest(filename: string | undefined) {
  if (filename === undefined) {
    return undefined;
  }
  if (filename === "") {
    throwExpectedCliError("Exact-state request filename must not be empty.");
  }
  const { readRegularFile } = await import("../infra/fs-safe.js");
  const { exactStateRetirementSchema } =
    await import("../agents/worktrees/snapshot-exact-state-contract.js");
  try {
    const { buffer } = await readRegularFile({ filePath: realpathSync(filename) });
    return exactStateRetirementSchema.parse(JSON.parse(buffer.toString("utf8")));
  } catch (cause) {
    const message = `Cannot read exact-state request ${filename}. Choose a readable regular JSON file and retry.`;
    throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message, cause });
  }
}

function printRecord(record: ManagedWorktreeRecord, json: boolean): void {
  if (json) {
    defaultRuntime.writeJson(record);
    return;
  }
  defaultRuntime.log(terminalText`${record.id}\t${record.path}`);
}

export function registerWorktreesCli(program: Command): void {
  const worktrees = program
    .command("worktrees")
    .description("Create, inspect, restore, and clean up managed worktrees");

  worktrees
    .command("list")
    .description("List active and restorable managed worktrees")
    .option("--json", "Output JSON", false)
    .action(async (opts: JsonOption) => {
      const result = await runWithLocalStateOwner<{
        worktrees: ManagedWorktreeRecord[];
        retirementCandidates?: string[];
      }>({
        method: "worktrees.list",
        params: {},
        target: "managed worktrees",
        recoveryCommand: "openclaw worktrees list --json",
        onForeignOwner: async ({ env, signal, assertCurrent }) => {
          const [{ readExistingRegistryWorktrees }, { worktreePathExists }] = await Promise.all([
            import("../agents/worktrees/registry-read.js"),
            import("../agents/worktrees/git.js"),
          ]);
          assertCurrent();
          const records = await readExistingRegistryWorktrees(env, signal);
          const visible = records.filter(
            (record) => record.removedAt === undefined || record.snapshotRef,
          );
          const retirementCandidates: string[] = [];
          for (const record of visible) {
            assertCurrent();
            if (record.removedAt === undefined && !(await worktreePathExists(record.path))) {
              retirementCandidates.push(record.id);
            }
          }
          assertCurrent();
          return { worktrees: visible, retirementCandidates };
        },
        runLocal: async ({ env, config, assertCurrent }) => {
          const { ManagedWorktreeService } = await import("../agents/worktrees/service.js");
          assertCurrent();
          const listed = await new ManagedWorktreeService({
            env,
            getConfig: () => config,
          }).list();
          assertCurrent();
          return { worktrees: listed };
        },
      });
      if (opts.json) {
        defaultRuntime.writeJson(result);
        return;
      }
      const { worktrees: records } = result;
      const retirementCandidates = new Set(result.retirementCandidates);
      if (records.length === 0) {
        defaultRuntime.log("No managed worktrees.");
        return;
      }
      defaultRuntime.log(
        renderTerminalSafeTable({
          width: getTerminalTableWidth(),
          columns: [
            { key: "ID", header: "ID", minWidth: 16, flex: true },
            { key: "Repo", header: "Repo", minWidth: 18, flex: true },
            { key: "Branch", header: "Branch", minWidth: 18, flex: true },
            { key: "Status", header: "Status", minWidth: 10 },
          ],
          rows: records.map((record) => ({
            ID: record.id,
            Repo: record.repoRoot,
            Branch: record.branch,
            Status: retirementCandidates.has(record.id)
              ? "missing (retirement candidate)"
              : record.removedAt
                ? "restorable"
                : (record.gcProtection ?? "active"),
          })),
        }).trimEnd(),
      );
    });

  worktrees
    .command("create")
    .description("Create a managed worktree")
    .argument("<repoRoot>", "Source git checkout")
    .option("--name <name>", "Managed worktree name")
    .option("--base-ref <ref>", "Git ref to branch from")
    .option(
      "--source-profile <name>",
      "Repository source profile; repeat to combine (default: full source)",
      (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
    )
    .option("--json", "Output JSON", false)
    .action(
      async (
        repoRoot: string,
        opts: JsonOption & { name?: string; baseRef?: string; sourceProfile?: string[] },
      ) => {
        const target = realpathSync.native(repoRoot);
        const identity = statSync(target, { bigint: true });
        const input = {
          repoRoot: target,
          name: opts.name,
          baseRef: opts.baseRef,
          ...(opts.sourceProfile?.length ? { profiles: [...opts.sourceProfile] } : {}),
        };
        printRecord(
          await runWithLocalStateOwner<ManagedWorktreeRecord>({
            method: "worktrees.create",
            params: { ...input, expectedRepoIdentity: `${identity.dev}:${identity.ino}` },
            target,
            recoveryCommand: "openclaw worktrees list --json",
            assertTargetCurrent: () => {
              const current = statSync(target, { bigint: true });
              if (current.dev !== identity.dev || current.ino !== identity.ino) {
                throw new Error("Source repository changed; rerun worktrees create.");
              }
            },
            runLocal: async ({ env, config, signal, assertCurrent }) => {
              const { ManagedWorktreeService } = await import("../agents/worktrees/service.js");
              assertCurrent();
              return new ManagedWorktreeService({ env, getConfig: () => config }).create({
                ...input,
                ownerKind: "manual",
                signal,
                commitGuard: assertCurrent,
              });
            },
          }),
          opts.json === true,
        );
      },
    );

  worktrees
    .command("remove")
    .description("Snapshot and remove a managed worktree")
    .argument("<id>", "Managed worktree id")
    .option("--force", "Remove even if snapshot creation fails", false)
    .addOption(
      new Option(
        "--retry-preserved",
        "Retry a preserved checkout after repairing its cause",
      ).conflicts("ifLossless"),
    )
    .addOption(
      new Option("--if-lossless", "Remove without force only when clean and published").conflicts(
        "force",
      ),
    )
    .addOption(
      new Option(
        "--owner-terminal-before <ms>",
        "Require a terminal session owner idle before epoch milliseconds (at least 24 hours ago)",
      ).implies({ ifLossless: true }),
    )
    .addOption(
      new Option(
        "--exact-state <file>",
        "Retire detached checkout using an owner-fenced exact-state JSON request",
      ).conflicts(["force", "ifLossless"]),
    )
    .option("--json", "Output JSON", false)
    .action(
      async (
        id: string,
        opts: JsonOption & {
          force?: boolean;
          ifLossless?: boolean;
          ownerTerminalBefore?: string;
          exactState?: string;
          retryPreserved?: boolean;
        },
      ) => {
        const terminalBefore =
          opts.ownerTerminalBefore === undefined
            ? undefined
            : parseStrictNonNegativeInteger(opts.ownerTerminalBefore);
        if (
          opts.ownerTerminalBefore !== undefined &&
          (terminalBefore === undefined || terminalBefore > Date.now() - 24 * 60 * 60 * 1000)
        ) {
          throwExpectedCliError(
            "--owner-terminal-before must be epoch milliseconds at least 24 hours ago.",
          );
        }
        const ownerCleanup = terminalBefore === undefined ? undefined : { terminalBefore };
        const exactState = await readExactStateRequest(opts.exactState);
        const result = await mutateWorktree<RemoveManagedWorktreeResult>(
          "worktrees.remove",
          GATEWAY_SERVER_CAPS.WORKTREES_REMOVE_OWNER,
          {
            id,
            force: opts.force,
            ifLossless: opts.ifLossless,
            ...(ownerCleanup ? { ownerCleanup } : {}),
            exactState,
            retryPreserved: opts.retryPreserved,
          },
          async (service, guard) => {
            if (opts.ifLossless) {
              if (!ownerCleanup) {
                let reported: ManagedWorktreeRunEndCleanup | undefined;
                const removed = await service.removeIfLossless(id, {
                  ...guard,
                  onCleanup: (outcome) => {
                    reported = outcome;
                  },
                });
                const { withReportedCleanupReason } =
                  await import("../agents/worktrees/gc-removal.js");
                const cleanup = withReportedCleanupReason(
                  (await service.listRegistryRecords()).find((record) => record.id === id)
                    ?.runEndCleanup,
                  reported,
                );
                return { removed, cleanup };
              }
              let cleanup: ManagedWorktreeRunEndCleanup | undefined;
              const removed = await service.removeIfLossless(id, {
                ...guard,
                ownerCleanup,
                onCleanup: (outcome) => {
                  cleanup = outcome;
                },
              });
              return { removed, cleanup };
            }
            return service.remove({
              id,
              ...guard,
              ...(exactState ? { exactState } : {}),
              reason: "manual-delete",
              allowSnapshotLoss: opts.force,
              retryPreserved: opts.retryPreserved,
            });
          },
        );
        if (result.preserved) {
          if (opts.json) {
            defaultRuntime.writeJson(result);
          } else {
            defaultRuntime.log(
              terminalText`Preserved ${id}: ${result.preserved.reason}. After repair, retry with --retry-preserved.`,
            );
          }
          const { exitCliAfterOutput } = await import("./one-shot-exit.js");
          exitCliAfterOutput(defaultRuntime, 1);
          return;
        }
        if (opts.ifLossless) {
          const { removed, cleanup } = result;
          const reason =
            ownerCleanup || cleanup?.outcome !== "failed" ? cleanup?.reason : undefined;
          if (opts.json) {
            defaultRuntime.writeJson({ removed, cleanup });
          } else {
            defaultRuntime.log(
              removed
                ? terminalText`Removed ${id} without force.`
                : terminalText`Retained ${id}: ${reason ?? cleanup?.outcome ?? "cleanup not admitted"}.`,
            );
          }
          return;
        }
        if (opts.json) {
          defaultRuntime.writeJson(result);
        } else {
          defaultRuntime.log(
            result.recoveryPath
              ? terminalText`Retired ${id}; original source retained at ${result.recoveryPath} for the snapshot recovery period.`
              : result.snapshotError
                ? terminalText`Removed ${id} without a snapshot: ${result.snapshotError}`
                : terminalText`Removed ${id}.`,
          );
        }
      },
    );

  worktrees
    .command("retire-snapshot")
    .description("Retire one removed snapshot whose source is retained elsewhere")
    .argument("<id>", "Removed managed worktree id")
    .requiredOption("--expected-ref <ref>", "Exact snapshot ref")
    .requiredOption("--expected-oid <oid>", "Exact snapshot commit")
    .requiredOption("--removed-at <milliseconds>", "Exact recorded removal time")
    .requiredOption("--retained-ref <ref>", "Retained branch or remote-tracking source ref")
    .requiredOption("--retained-oid <oid>", "Exact retained source commit")
    .option("--json", "Output JSON", false)
    .action(
      async (
        id: string,
        opts: JsonOption & {
          expectedRef: string;
          expectedOid: string;
          removedAt: string;
          retainedRef: string;
          retainedOid: string;
        },
      ) => {
        const removedAt = parseStrictNonNegativeInteger(opts.removedAt);
        if (removedAt === undefined) {
          throwExpectedCliError(
            `--removed-at must be a non-negative integer (epoch milliseconds). Got: ${JSON.stringify(opts.removedAt)}`,
          );
        }
        const input = {
          id,
          expectedSnapshotRef: opts.expectedRef,
          expectedSnapshotOid: opts.expectedOid,
          expectedRemovedAt: removedAt,
          retainedSourceRef: opts.retainedRef,
          expectedRetainedSourceOid: opts.retainedOid,
        };
        const result = await mutateWorktree(
          "worktrees.retireSnapshot",
          GATEWAY_SERVER_CAPS.WORKTREES_RETIRE_SNAPSHOT_OWNER,
          input,
          (service, guard) => service.retireSnapshot({ ...input, ...guard }),
        );
        if (opts.json) {
          defaultRuntime.writeJson(result);
        } else {
          defaultRuntime.log(terminalText`Retired snapshot ${id}.`);
        }
      },
    );

  worktrees
    .command("recover-removal")
    .description("Resume interrupted removal from its original clean snapshot")
    .argument("<id>", "Managed worktree id")
    .requiredOption("--snapshot <oid>", "Expected pending snapshot commit")
    .option("--json", "Output JSON", false)
    .action(async (id: string, opts: JsonOption & { snapshot: string }) => {
      const input = { id, snapshot: opts.snapshot };
      const result = await mutateWorktree(
        "worktrees.recoverRemoval",
        GATEWAY_SERVER_CAPS.WORKTREES_RECOVER_REMOVAL_OWNER,
        input,
        (service, guard) => service.recoverRemoval({ ...input, ...guard }),
      );
      if (opts.json) {
        defaultRuntime.writeJson(result);
      } else {
        defaultRuntime.log(terminalText`Completed removal of ${id}; original snapshot retained.`);
      }
    });

  worktrees
    .command("restore")
    .description("Restore a managed worktree from its snapshot")
    .option(
      "--recover-exact-state <file>",
      "Reconcile a completed but unfinalized exact-state retirement using its original JSON request",
    )
    .argument("<id>", "Managed worktree id")
    .option("--json", "Output JSON", false)
    .action(async (id: string, opts: JsonOption & { recoverExactState?: string }) => {
      const recoverExactState = await readExactStateRequest(opts.recoverExactState);
      const input = { id, ...(recoverExactState ? { recoverExactState } : {}) };
      printRecord(
        await mutateWorktree(
          "worktrees.restore",
          GATEWAY_SERVER_CAPS.WORKTREES_RESTORE_OWNER,
          input,
          (service, guard) => service.restore({ ...input, ...guard }),
        ),
        opts.json === true,
      );
    });

  worktrees
    .command("gc")
    .description("Queue background managed worktree cleanup or inspect its progress")
    .option("--job <id>", "Show progress for a previously queued cleanup job")
    .option("--retry-deferred", "Reinspect deferred checkouts and retry Git maintenance", false)
    .option("--json", "Output JSON", false)
    .action(async (opts: JsonOption & { job?: string; retryDeferred?: boolean }) => {
      if (opts.job === "") {
        throwExpectedCliError("--job must not be empty.");
      }
      const { formatWorktreeGcResult } = await import("../agents/worktrees/gc-result.js");
      const result = await mutateWorktree<ManagedWorktreeGcResult | ManagedWorktreeGcReceipt>(
        "worktrees.gc",
        GATEWAY_SERVER_CAPS.WORKTREES_GC_OWNER,
        {
          ...(opts.job ? { jobId: opts.job } : {}),
          ...(opts.retryDeferred ? { retryDeferred: true } : {}),
        },
        async (service, guard, config) => {
          if (opts.job) {
            throwExpectedCliError(
              "Cleanup progress belongs to the running Gateway; start it before querying this job.",
            );
          }
          const { createManagedWorktreeOwnerPolicy } =
            await import("../agents/worktrees/owner-protection.js");
          const state = await import("../state/agent-database-admission.js");
          state.recordAgentDatabaseAdmissions(
            await state.evaluateAgentDatabaseAdmissions(config).catch((cause: unknown) => [
              state.createAgentDatabaseInspectionRefusal({
                agentId: "unknown",
                paths: [],
                reason: formatErrorMessage(cause),
              }),
            ]),
          );
          return service.gc({
            ...guard,
            retryDeferred: opts.retryDeferred,
            ...createManagedWorktreeOwnerPolicy(config),
          });
        },
      );
      if (opts.json) {
        defaultRuntime.writeJson(result);
      } else {
        defaultRuntime.log(
          "jobId" in result
            ? terminalText`Worktree cleanup ${result.state}: ${result.jobId}. ${formatWorktreeGcResult(result)}\nProgress: openclaw worktrees gc --job ${result.jobId}` +
                (result.error ? terminalText`\n${result.error}` : "")
            : terminalText`${formatWorktreeGcResult(result)}`,
        );
      }
      if (result.outcome === "partial" || ("state" in result && result.state === "failed")) {
        const { exitCliAfterOutput } = await import("./one-shot-exit.js");
        exitCliAfterOutput(defaultRuntime, 1);
      }
    });

  applyParentDefaultHelpAction(worktrees);
}
