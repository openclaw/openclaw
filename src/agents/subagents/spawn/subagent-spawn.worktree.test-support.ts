import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureMethodCall } from "../../../../test/helpers/capture-method-call.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../../test/helpers/promise.js";
import {
  listSessionEntryKeysReadOnly,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { registerProjectRegistry } from "../../../projects/project-registry.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import { normalizeAcceptedSessionSpawnResult } from "../../accepted-session-spawn.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent.js";
import { readToolEffectReceipt } from "../../tool-effect-receipt.js";
import { updateRegistryWorktree } from "../../worktrees/registry.js";
import * as runLeaseStore from "../../worktrees/run-lease-store.js";
import { managedWorktrees, ManagedWorktreeService } from "../../worktrees/service.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { activateSubagentRegistry } from "../registry/subagent-registry.js";
import { cleanupProvisionalSession } from "./subagent-spawn-cleanup.js";
import type {
  BoundParent,
  SpawnBoundaryOptions,
} from "./subagent-spawn.participants.test-support.js";
import { readBoundExecutionState } from "./subagent-spawn.production-boundary.diagnostics.test-support.js";
import { createBoundSpawnInvocation } from "./subagent-spawn.production-boundary.test-support.js";

const whenIdle = (bound: BoundParent, run: () => void | Promise<void> = () => {}) =>
  AsyncWorkScope.runWhenAllIdle(() => [bound.execution], run);
const gitAt = (repository: string, ...args: string[]) =>
  execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();

async function createSpawnTestRepo(repository: string) {
  await fs.mkdir(repository);
  gitAt(repository, "init", "-b", "main");
  await fs.writeFile(path.join(repository, "README.md"), "synthetic source\n");
  gitAt(repository, "add", "README.md");
  gitAt(
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "fixture",
  );
}

export function registerManagedWorktreeSpawnCases(
  options: SpawnBoundaryOptions & {
    stateDir: () => string;
    settleRegistry: () => Promise<void>;
  },
) {
  const { createBoundParent, createBoundGateway, runEmbeddedAgent } = options;
  describe("managed worktrees", () => {
    let dispose = async () => {};
    afterEach(async () => {
      const cleanup = dispose;
      dispose = async () => {};
      await cleanup();
    });
    it("starts six concurrent hidden children sharing their parent's managed worktree", async ({
      signal,
    }) => {
      const repository = path.join(options.stateDir(), "source");
      await createSpawnTestRepo(repository);
      const childCount = 6;
      const bound = await createBoundParent(undefined, { maxChildrenPerAgent: childCount });
      const parentScope = { storePath: bound.storePath, sessionKey: bound.parentSessionKey };
      const checkout = await managedWorktrees.create({
        repoRoot: repository,
        name: "shared-parent",
        ownerKind: "session",
        ownerId: bound.parentSessionKey,
      });
      await upsertSessionEntryCore(parentScope, {
        spawnedCwd: checkout.path,
        sessionRoot: checkout.path,
        worktree: { id: checkout.id, branch: checkout.branch, repoRoot: checkout.repoRoot },
      });
      const inactiveAt = Date.now() - 10 * 60_000;
      await updateRegistryWorktree(process.env, checkout.id, { lastActiveAt: inactiveAt });
      const { runtime } = await createBoundGateway(bound);
      const allObserved = createDeferred();
      const releaseSiblings = createDeferred();
      const modelStarted = createDeferred();
      const admitLease = runLeaseStore.admitWorktreeRunLeaseRowAsync;
      const observedActivity: Array<number | undefined> = [];
      const leaseGate = vi
        .spyOn(runLeaseStore, "admitWorktreeRunLeaseRowAsync")
        .mockImplementation(async (...args) => {
          if (args[1].worktreeId === checkout.id) {
            const first = observedActivity.length === 0;
            observedActivity.push(args[1].observed?.lastActiveAt);
            if (observedActivity.length === childCount) {
              allObserved.resolve();
            }
            await (first ? allObserved.promise : releaseSiblings.promise);
          }
          return admitLease(...args);
        });
      runEmbeddedAgent.mockImplementation(async () => {
        modelStarted.resolve();
        return { payloads: [{ text: "done" }], meta: { durationMs: 1 } };
      });
      const spawn = createBoundSpawnInvocation(
        { ...bound, workspaceDir: checkout.path },
        { context: "isolated", expectsCompletionMessage: false },
      );
      const launches = Promise.allSettled(
        Array.from({ length: childCount }, (_, i) => spawn(`spawn-shared-${i}`, signal)),
      );
      dispose = async () => {
        allObserved.resolve();
        releaseSiblings.resolve();
        await launches;
        try {
          await whenIdle(bound, () => bound.execution.drain());
        } finally {
          leaseGate.mockRestore();
          runtime.close();
          bound.admission.close();
          bound.parent.cleanup();
        }
      };
      const results = await withinTest(launches, signal);
      const children = results.map((result) => {
        if (result.status === "rejected") {
          throw result.reason;
        }
        return expectDefined(
          normalizeAcceptedSessionSpawnResult(result.value),
          JSON.stringify(result.value.details),
        );
      });
      const idle = whenIdle(bound);
      await withinTest(
        awaitGateBeforeSettlement(modelStarted.promise, idle, "No child reached the model"),
        signal,
      );
      expect(observedActivity).toEqual(Array(childCount).fill(inactiveAt));
      expect(
        (await managedWorktrees.findLiveByOwner("session", bound.parentSessionKey))?.lastActiveAt,
      ).toBeGreaterThan(inactiveAt);
      releaseSiblings.resolve();
      await withinTest(idle, signal);
      const outcomes = children.map(({ runId }) => {
        const receipt = asOptionalRecord(bound.context.dedupe.get(`agent:${runId}`));
        return {
          started: runEmbeddedAgent.mock.calls.some(([params]) => params.runId === runId),
          error: asOptionalRecord(receipt?.error)?.message,
        };
      });
      expect(outcomes).toEqual(
        Array.from({ length: childCount }, () => ({ started: true, error: undefined })),
      );
      expect(loadSessionEntry(parentScope)?.worktree?.id).toBe(checkout.id);
    });

    it.for([
      { source: "parent folder", cleanup: "keep" },
      { source: "explicit project", cleanup: "delete" },
    ] as const)(
      "runs a hidden managed worktree from $source with cleanup=$cleanup",
      async ({ source, cleanup }, { signal }) => {
        const repository = path.join(options.stateDir(), "source");
        let projectId = "";
        const git = (...args: string[]) => gitAt(repository, ...args);
        const preparationStarted = createDeferred();
        const releasePreparation = createDeferred();
        const modelStarted = createDeferred();
        const modelResult = createDeferred<EmbeddedAgentRunResult>();
        let ownedBound: BoundParent | undefined;
        let ownedGateway: Awaited<ReturnType<typeof createBoundGateway>> | undefined;
        let spawn: ReturnType<ReturnType<typeof createBoundSpawnInvocation>> | undefined =
          undefined;
        let restoreAllocation: (() => void) | undefined;
        let childSessionKey: string | undefined;

        dispose = async () => {
          releasePreparation.resolve();
          modelResult.resolve({ payloads: [], meta: { durationMs: 1 } });
          // A timeout can precede admission. Join started setup and spawn before
          // observing idle so neither can launch work after the Gateway closes.
          await setup.catch(() => undefined);
          if (signal.aborted) {
            ownedBound?.parent.controller.abort(signal.reason);
          }
          const settledSpawn = await spawn?.catch(() => undefined);
          childSessionKey ??= normalizeAcceptedSessionSpawnResult(settledSpawn)?.childSessionKey;
          const bound = ownedBound;
          if (!bound) {
            return;
          }
          try {
            await whenIdle(bound);
            const entry = childSessionKey
              ? loadSessionEntry({
                  storePath: bound.storePath,
                  sessionKey: childSessionKey,
                })
              : undefined;
            if (entry && ownedGateway && childSessionKey) {
              const cleanupKey = childSessionKey;
              const deleted = await withPluginRuntimeGatewayRequestScope(
                { context: ownedGateway.context, isWebchatConnect: () => false },
                () =>
                  cleanupProvisionalSession(cleanupKey, {
                    expectedSessionId: entry.sessionId,
                    expectedLifecycleRevision: entry.lifecycleRevision,
                  }),
              );
              expect(deleted, "retained child cleanup through the fixture Gateway").toBe(true);
            }
          } finally {
            await whenIdle(bound, () => bound.execution.drain()).finally(() => {
              restoreAllocation?.();
              ownedGateway?.runtime.close();
              bound.admission.close();
              bound.parent.cleanup();
            });
          }
        };

        const setup = (async () => {
          signal.throwIfAborted();
          await createSpawnTestRepo(repository);
          signal.throwIfAborted();
          projectId = (await registerProjectRegistry({ path: repository, name: "Spawn fixture" }))
            .id;
          signal.throwIfAborted();
          ownedBound = await createBoundParent();
          if (source === "parent folder") {
            // Model an existing session opened on a registered checkout as a plain folder.
            await upsertSessionEntryCore(
              { storePath: ownedBound.storePath, sessionKey: ownedBound.parentSessionKey },
              { sessionRoot: repository, spawnedCwd: repository },
            );
          }
          signal.throwIfAborted();
          ownedGateway = await createBoundGateway(ownedBound);
          vi.mocked(ownedGateway.runtime.lifecycle.waitForAgent).mockRestore();
          await activateSubagentRegistry(ownedBound.resolveGatewayContext);
          signal.throwIfAborted();
          const allocate = captureMethodCall("createWithOutcome")(ManagedWorktreeService.prototype);
          const allocation = vi
            .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
            .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
              preparationStarted.resolve();
              await releasePreparation.promise;
              return allocate(this, params);
            });
          restoreAllocation = () => allocation.mockRestore();
          runEmbeddedAgent.mockImplementationOnce(() => {
            modelStarted.resolve();
            return modelResult.promise;
          });
        })();
        await withinTest(setup, signal);
        const bound = expectDefined(ownedBound, "prepared Gateway parent");
        signal.throwIfAborted();
        if (cleanup === "keep") {
          const keys = () => listSessionEntryKeysReadOnly({ storePath: bound.storePath });
          const before = keys();
          spawn = createBoundSpawnInvocation(bound, {
            visible: false,
            projectId,
            worktree: true,
            worktreeName: "codex/qa-telemetry-prompt-cache-20261016",
          })();
          const rejected = await withinTest(
            spawn.catch((error: unknown) => error),
            signal,
          );
          expect(rejected, JSON.stringify(rejected)).toBeInstanceOf(Error);
          expect(rejected).toHaveProperty(
            "message",
            "worktree name must match [a-z0-9][a-z0-9-]{0,63}",
          );
          expect(readToolEffectReceipt(rejected)).toEqual({ state: "not_started" });
          expect(keys()).toEqual(before);
          expect(subagentRuns.size).toBe(0);
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
        }
        const invocation = new AbortController();
        spawn = createBoundSpawnInvocation(bound, {
          visible: false,
          context: "isolated",
          ...(source === "explicit project" ? { projectId } : {}),
          worktree: true,
          worktreeName: `hidden-${cleanup}`,
          worktreeBaseRef: "main",
          cleanup,
          ...(cleanup === "keep"
            ? { completionTarget: "parent" }
            : { expectsCompletionMessage: false }),
        })("spawn-managed-worktree", invocation.signal);
        const spawned = await withinTest(spawn, signal);
        expect(spawned.details, JSON.stringify(spawned)).toMatchObject({
          status: "accepted",
          context: "isolated",
        });
        // Accepted workspace preparation belongs to the child, even after the invocation ends.
        invocation.abort(new Error("Spawn invocation ended"));
        const details = expectDefined(
          normalizeAcceptedSessionSpawnResult(spawned),
          "accepted spawn",
        );
        childSessionKey = details.childSessionKey;
        const childScope = { storePath: bound.storePath, sessionKey: childSessionKey };
        expect(loadSessionEntry(childScope)).toMatchObject({
          ...(source === "explicit project" ? { projectId } : {}),
          pendingWorktree: {
            name: `hidden-${cleanup}`,
            baseRef: "main",
            ...(source === "parent folder" ? { source: { kind: "project", id: projectId } } : {}),
          },
          spawnDepth: 2,
        });
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        const executionIdle = whenIdle(bound);
        const enter = (gate: Promise<void>, stage: string) =>
          withinTest(
            awaitGateBeforeSettlement(gate, executionIdle, `Child ended before ${stage}`),
            signal,
          );
        await enter(preparationStarted.promise, "workspace preparation");
        releasePreparation.resolve();
        try {
          await enter(modelStarted.promise, "model entry");
        } catch (cause) {
          if (signal.aborted) {
            throw cause;
          }
          const receipt = asOptionalRecord(bound.context.dedupe.get(`agent:${details.runId}`));
          const error = asOptionalRecord(receipt?.error);
          const original = asOptionalRecord(error?.cause);
          // Inspect only terminal errors from this synthetic child before teardown retires it.
          const diagnostic = {
            ...readBoundExecutionState(bound, details.runId),
            errorMessage:
              typeof error?.message === "string" ? error.message.slice(0, 1_000) : undefined,
            causeMessage:
              typeof original?.message === "string" ? original.message.slice(0, 1_000) : undefined,
          };
          throw new Error(`Child ended before model entry: ${JSON.stringify(diagnostic)}`, {
            cause,
          });
        }
        const child = loadSessionEntry(childScope);
        const checkout = expectDefined(
          await managedWorktrees.findLiveByOwner("session", childSessionKey),
          "child managed worktree",
        );
        expect(checkout).toMatchObject({
          branch: `openclaw/hidden-${cleanup}`,
          ownerKind: "session",
        });
        expect(child).toMatchObject({
          spawnedCwd: checkout.path,
          sessionRoot: checkout.path,
          worktree: { id: checkout.id, branch: checkout.branch, repoRoot: repository },
        });
        expect(child?.pendingWorktree).toBeUndefined();
        expect(runEmbeddedAgent.mock.calls[0]?.[0].workspaceDir).toBe(checkout.path);
        expect(gitAt(checkout.path, "branch", "--show-current")).toBe(checkout.branch);
        await fs.writeFile(path.join(checkout.path, "result.txt"), "preserve this result\n");
        modelResult.resolve({ payloads: [{ text: "done" }], meta: { durationMs: 1 } });
        await withinTest(executionIdle, signal);
        await withinTest(options.settleRegistry(), signal);
        await withinTest(whenIdle(bound), signal);
        if (cleanup === "delete") {
          expect(loadSessionEntry(childScope)).toBeUndefined();
          await expect(fs.stat(checkout.path)).rejects.toMatchObject({ code: "ENOENT" });
          expect(git("show", `refs/openclaw/snapshots/${checkout.id}:result.txt`)).toBe(
            "preserve this result",
          );
        } else {
          expect(loadSessionEntry(childScope)?.worktree?.id).toBe(checkout.id);
          expect(await fs.readFile(path.join(checkout.path, "result.txt"), "utf8")).toBe(
            "preserve this result\n",
          );
        }
      },
    );
  });
}
