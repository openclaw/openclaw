import { describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { operatorRecoverySnapshotFixture } from "../../gateway/server/client-fixtures.test-support.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { mergeCanonicalUserProfiles } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { toPublicCronJob } from "../public-job.js";
import { readCronJobScratchState } from "../scratch-store.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import { applyJobPatch } from "./jobs.js";
import { add, remove, update, updateWithPrecondition } from "./ops-mutations.js";
import { writeScratch } from "./ops-read.js";
import { createOkIsolatedCronStateFactory } from "./ops.test-support.js";
import type { CronAddOptions, CronAddResult, CronUpdateOptions } from "./state.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "cron-service-ops-authority",
});
const createOkIsolatedCronState = createOkIsolatedCronStateFactory(logger);
const jobInput = {
  name: "authority",
  enabled: true,
  schedule: { kind: "every" as const, everyMs: 60_000 },
  sessionTarget: "isolated" as const,
  wakeMode: "now" as const,
  payload: { kind: "agentTurn" as const, message: "run" },
};

function requireDeclarativeAddResult(result: CronAddResult) {
  if (!("job" in result)) {
    throw new Error("expected declarative cron result");
  }
  return result;
}

describe("scheduled tool policy provenance", () => {
  it.each([
    ["update", true],
    ["update", false],
    ["declarative", true],
    ["declarative", false],
  ] as const)(
    "retires an unsealed app grant when instructions change through %s (tools echoed=%s)",
    async (mode, echoTools) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const runtimeAuthority = {
        version: 1 as const,
        runtimeId: "fixture-runtime",
        namespace: "fixture-calendar",
        payload: { account: "original-account" },
      };
      const input = {
        ...jobInput,
        ...(mode === "declarative" ? { declarationKey: "fixture:unsealed-app-authority" } : {}),
        payload: { ...jobInput.payload, toolsAllow: ["calendar_search"] },
      };
      const created = await add(state, input, { captureRuntimeAuthority: () => runtimeAuthority });
      const payload = {
        kind: "agentTurn" as const,
        message: "Different instructions",
        ...(echoTools ? { toolsAllow: input.payload.toolsAllow } : {}),
      };
      if (mode === "update") {
        await update(state, created.id, { payload });
      } else {
        await add(state, { ...input, payload });
      }
      const saved = (await loadCronStore(storePath)).jobs[0];
      expect(saved?.runtimeAuthority).toBeUndefined();
      expect(saved?.runtimeAuthorityRecoveryRequired).toBe(true);
    },
  );

  it.each(["update", "declarative"] as const)(
    "only accepts the first operator sign-in from a recorded owner’s current profile through %s",
    async (mode) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const source = (profileId: string): NonNullable<CronAddOptions["operatorSource"]> => ({
        version: 1,
        kind: "gateway",
        agentId: "main",
        sourceRunId: profileId,
        snapshot: operatorRecoverySnapshotFixture(profileId, "fixture", {
          scopes: ["operator.write"],
        }),
      });
      const input = {
        ...jobInput,
        enabled: false,
        agentId: "main",
        ...(mode === "declarative" ? { declarationKey: "fixture:first-operator-sign-in" } : {}),
      };
      const recorded = ensureProfileForEmail(`first-sign-in-${mode}-old@example.test`).id;
      const owner = ensureProfileForEmail(`first-sign-in-${mode}-owner@example.test`).id;
      const created = await add(state, input, {
        createdActor: { type: "human", source: "profile", id: recorded },
      });
      await mergeCanonicalUserProfiles(recorded, owner);
      const mutate = async (profileId: string | undefined, message?: string, enabled?: boolean) => {
        const patch = {
          displayName: "Updated label",
          ...(enabled !== undefined ? { enabled } : {}),
          ...(message ? { payload: { kind: "agentTurn" as const, message } } : {}),
        };
        const next = structuredClone((await loadCronStore(storePath)).jobs[0]!);
        applyJobPatch(next, patch);
        const options = {
          operatorSource: profileId ? source(profileId) : undefined,
          operatorSourceCaptured: profileId ? true : undefined,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(next),
        } satisfies CronUpdateOptions;
        return mode === "update"
          ? update(state, created.id, patch, options)
          : add(
              state,
              { ...input, ...patch },
              { ...options, enabledExplicit: enabled !== undefined },
            );
      };
      await mutate("other");
      const before = await loadCronStore(storePath);
      expect(before.jobs[0]?.displayName).toBe("Updated label");
      expect(before.jobs[0]?.operatorSource).toBeUndefined();
      await expect(mutate("other", "Different instructions")).rejects.toThrow("original requester");
      await expect(mutate(undefined, "Unsigned instructions")).rejects.toThrow(
        "original requester",
      );
      await expect(mutate("other", undefined, true)).rejects.toThrow("original requester");
      await expect(mutate(undefined, undefined, true)).rejects.toThrow("original requester");
      expect(await loadCronStore(storePath)).toEqual(before);
      await mutate(owner, "Reviewed instructions", true);
      const saved = (await loadCronStore(storePath)).jobs[0];
      expect(saved?.ownerProfileId).toBe(recorded);
      expect(saved?.enabled).toBe(true);
      expect(saved?.operatorSource?.source.snapshot.profileId).toBe(owner);
      expect(saved?.useTransferredOwnerAccount).toBeUndefined();
      expect(saved?.payload).toMatchObject({ message: "Reviewed instructions" });
    },
  );

  it.each(["update", "declarative"] as const)(
    "requires the saved requester before replacing an app grant through %s",
    async (mode) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const source = (profileId: string): NonNullable<CronAddOptions["operatorSource"]> => ({
        version: 1,
        kind: "gateway",
        agentId: "main",
        sourceRunId: profileId,
        snapshot: operatorRecoverySnapshotFixture(profileId, "fixture", {
          scopes: ["operator.write"],
        }),
      });
      const original = {
        version: 1 as const,
        runtimeId: "fixture-runtime",
        namespace: "fixture-calendar",
        payload: { account: "calendar", actions: ["read"] },
      };
      const replacement = {
        ...original,
        payload: { account: "calendar", actions: ["read", "delete"] },
      };
      const input = {
        ...jobInput,
        agentId: "main",
        ...(mode === "declarative" ? { declarationKey: "fixture:sealed-app-authority" } : {}),
        payload: { ...jobInput.payload, toolsAllow: ["calendar_search"] },
      };
      const created = await add(state, input, {
        operatorSource: source("owner"),
        captureRuntimeAuthority: () => original,
      });
      const patch = { payload: { kind: "agentTurn" as const, toolsAllow: ["calendar_search"] } };
      const mutate = (
        options?: Pick<
          CronUpdateOptions,
          | "captureRuntimeAuthority"
          | "operatorSource"
          | "operatorSourceCaptured"
          | "operatorSourceExecutionRevision"
        >,
      ) =>
        mode === "update"
          ? update(state, created.id, { ...patch, description: "Timing form echo" }, options)
          : add(state, { ...input, description: "Timing form echo" }, options);
      await mutate();
      const before = await loadCronStore(storePath);
      expect(before.jobs[0]?.runtimeAuthority).toEqual(original);
      const captureRuntimeAuthority = () => replacement;
      await expect(mutate({ captureRuntimeAuthority })).rejects.toThrow("original requester");
      await expect(
        mutate({
          captureRuntimeAuthority,
          operatorSource: source("other-manager"),
          operatorSourceCaptured: true,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(before.jobs[0]!),
        }),
      ).rejects.toThrow("original requester");
      expect(await loadCronStore(storePath)).toEqual(before);
      await mutate({
        captureRuntimeAuthority,
        operatorSource: source("owner"),
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(before.jobs[0]!),
      });
      expect((await loadCronStore(storePath)).jobs[0]?.runtimeAuthority).toEqual(replacement);
    },
  );

  it("checks the saved requester for execution edits bundled with a paused owner assignment", async () => {
    const { storePath } = await makeStorePath();
    const state = createOkIsolatedCronState({ storePath, now: Date.now() });
    const source = (profileId: string): NonNullable<CronAddOptions["operatorSource"]> => ({
      version: 1,
      kind: "gateway",
      agentId: "main",
      sourceRunId: profileId,
      snapshot: operatorRecoverySnapshotFixture(profileId, "fixture", {
        scopes: ["operator.write"],
      }),
    });
    const created = await add(
      state,
      { ...jobInput, enabled: false, agentId: "main" },
      {
        createdActor: { type: "human", source: "profile", id: "owner" },
        operatorSource: source("owner"),
      },
    );
    const before = await loadCronStore(storePath);
    const payload = { kind: "agentTurn" as const, message: "Changed during assignment" };
    const patch = { ownerProfileId: "recipient", payload };
    const requested = structuredClone(before.jobs[0]!);
    applyJobPatch(requested, patch);
    const revision = resolveCronOperatorExecutionRevision(requested);
    const options = (profileId: string, executionRevision = revision): CronUpdateOptions => ({
      operatorSource: source(profileId),
      operatorSourceCaptured: true,
      operatorSourceExecutionRevision: executionRevision,
    });
    for (const capture of [undefined, options("intruder"), options("owner", "stale")]) {
      await expect(update(state, created.id, patch, capture)).rejects.toThrow("original requester");
      expect(await loadCronStore(storePath)).toEqual(before);
    }
    await update(state, created.id, patch, options("owner"));
    const saved = (await loadCronStore(storePath)).jobs[0]!;
    expect(saved).toMatchObject({
      ownerProfileId: "recipient",
      enabled: false,
      ownerTransferPending: true,
      payload,
    });
    expect(saved.operatorSource).toBeUndefined();
  });

  it("accepts a merged pending recipient's app grant after preliminary validation", async () => {
    const { storePath } = await makeStorePath();
    const state = createOkIsolatedCronState({ storePath, now: Date.now() });
    const original = {
      version: 1 as const,
      runtimeId: "fixture-runtime",
      namespace: "fixture-calendar",
      payload: { account: "old-account" },
    };
    const created = await add(
      state,
      { ...jobInput, enabled: false, agentId: "main" },
      { captureRuntimeAuthority: () => original },
    );
    const recorded = ensureProfileForEmail("pending-old@example.test").id;
    const recipient = ensureProfileForEmail("pending-recipient@example.test").id;
    const pending = {
      ...created,
      ownerProfileId: recorded,
      ownerTransferPending: true as const,
    };
    await writeCronStoreSnapshot({ storePath, jobs: [pending] });
    await mergeCanonicalUserProfiles(recorded, recipient);
    const replacement = { ...original, payload: { account: "recipient-account" } };
    const captureRuntimeAuthority = vi.fn(() => replacement);
    const options = {
      captureRuntimeAuthority,
      operatorSource: {
        version: 1 as const,
        kind: "gateway" as const,
        agentId: "main",
        sourceRunId: "recipient",
        snapshot: operatorRecoverySnapshotFixture(recipient, "fixture", {
          scopes: ["operator.write"],
        }),
      },
      operatorSourceCaptured: true as const,
      operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
        ...pending,
        enabled: true,
      }),
    };
    await expect(
      update(state, created.id, { schedule: { kind: "cron", expr: "0 0 30 2 *" } }, options),
    ).rejects.toThrow(/no upcoming run time/);
    expect(captureRuntimeAuthority).not.toHaveBeenCalled();
    await expect(
      update(
        state,
        created.id,
        { enabled: true },
        {
          ...options,
          operatorSource: {
            ...options.operatorSource,
            snapshot: { ...options.operatorSource.snapshot, profileId: "other-recipient" },
          },
        },
      ),
    ).rejects.toThrow(/fresh execution authority|Accept the transfer/);
    expect(captureRuntimeAuthority).not.toHaveBeenCalled();
    await update(state, created.id, { enabled: true }, options);
    expect(captureRuntimeAuthority).toHaveBeenCalledOnce();
    const saved = (await loadCronStore(storePath)).jobs[0];
    expect(saved).toMatchObject({
      enabled: true,
      ownerProfileId: recipient,
      useTransferredOwnerAccount: true,
      runtimeAuthority: replacement,
      operatorSource: { source: { snapshot: { profileId: recipient } } },
    });
    expect(saved?.ownerTransferPending).toBeUndefined();
  });

  it.each(["script", "command"] as const)(
    "requires the receiving owner before enabling a transferred %s",
    async (kind) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const created = await add(
        state,
        {
          ...jobInput,
          enabled: false,
          agentId: "main",
          payload:
            kind === "script" ? { kind, script: "return {}" } : { kind, argv: ["fixture-command"] },
        },
        { createdActor: { type: "human", source: "profile", id: "previous" } },
      );
      await update(state, created.id, { ownerProfileId: "recipient" });
      const pending = (await loadCronStore(storePath)).jobs[0]!;
      expect(pending).toMatchObject({ enabled: false, ownerTransferPending: true });
      await expect(update(state, created.id, { enabled: true })).rejects.toThrow(
        "fresh execution authority",
      );
      const source = (scopes: string[]): NonNullable<CronAddOptions["operatorSource"]> => ({
        version: 1,
        kind: "gateway",
        agentId: "main",
        sourceRunId: "recipient",
        snapshot: operatorRecoverySnapshotFixture("recipient", "fixture", { scopes }),
      });
      const options = (scopes: string[]): CronUpdateOptions => ({
        operatorSource: source(scopes),
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(pending),
      });
      if (kind === "command") {
        await expect(
          update(state, created.id, { enabled: true }, options(["operator.write"])),
        ).rejects.toThrow("fresh execution authority");
      }
      await update(
        state,
        created.id,
        { enabled: true },
        options([kind === "command" ? "operator.admin" : "operator.write"]),
      );
      const saved = (await loadCronStore(storePath)).jobs[0]!;
      expect(saved).toMatchObject({
        enabled: true,
        useTransferredOwnerAccount: true,
        operatorSource: { source: { snapshot: { profileId: "recipient" } } },
      });
      expect(saved.ownerTransferPending).toBeUndefined();
    },
  );

  it.each(["agentTurn", "script"] as const)(
    "retains a %s continuation source and refuses executable edits without its requester",
    async (kind) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const sessionKey = "agent:main:continuation";
      const source = {
        version: 1,
        agentId: "main",
        sessionKey,
        sessionId: "source-session",
        sourceRunId: "creator-run",
        snapshot: {
          profileId: "fixture-operator",
          ...(kind === "script"
            ? {
                openclawIdPrincipal: {
                  kind: "member" as const,
                  peerKey: `iroh:${"fa".repeat(32)}`,
                  accountId: "script-member",
                  role: "operator" as const,
                  authority: { clawId: "script-claw", rootPub: "script-root", listedSeq: 1 },
                },
              }
            : {}),
          scopes: ["operator.write"],
          assignedRole: null,
          githubLogin: null,
          grant: null,
          aliasBindingIds: [],
          authPolicy: {
            generation: "",
            grantGeneration: "fixture-generation",
            role: "operator",
            authMethod: "token",
          },
          controlUiAdmin: true,
          localOperator: false,
          sourceIngress: "control-ui",
        },
      } satisfies NonNullable<CronAddOptions["operatorSource"]>;
      const created = await add(
        state,
        {
          ...jobInput,
          agentId: "main",
          sessionTarget: kind === "script" ? "isolated" : `session:${sessionKey}`,
          owner: { agentId: "main", sessionKey, accountId: "default" },
          payload:
            kind === "agentTurn"
              ? { ...jobInput.payload, toolsAllow: ["*"] }
              : { kind: "script", script: "return {}", toolsAllow: ["*"] },
        },
        {
          operatorSource: source,
          sourceConversation: { sessionKey, sessionId: source.sessionId },
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey: sessionKey,
            ownerAccountId: "default",
          },
        },
      );
      expect(created.operatorSource?.source).toEqual(source);
      const stored = (await loadCronStore(storePath)).jobs[0];
      expect(stored?.operatorSource).toEqual(created.operatorSource);
      expect(toPublicCronJob(created)).not.toHaveProperty("operatorSource");
      const display = await update(state, created.id, { description: "Readable description" });
      expect(display.operatorSource).toEqual(created.operatorSource);
      const before = await loadCronStore(storePath);
      await expect(
        update(state, created.id, {
          payload: { kind: "agentTurn", message: "A different task" },
        }),
      ).rejects.toThrow("original requester");
      expect(await loadCronStore(storePath)).toEqual(before);
    },
  );
  it("guards scratch and removal at their locked mutation owners", async () => {
    const { storePath } = await makeStorePath();
    const state = createOkIsolatedCronState({ storePath, now: Date.now() });
    const job = await add(state, {
      ...jobInput,
      name: "guarded",
    });
    const commitGuard = vi.fn(() => {
      throw new TypeError("authority closed");
    });

    const scratchBlockerEnteredGate = createEnteredGate();
    const scratchBlocker = updateWithPrecondition(
      state,
      job.id,
      {},
      scratchBlockerEnteredGate.wait,
    );
    await scratchBlockerEnteredGate.entered;
    const scratchWrite = writeScratch(state, job.id, { content: "notes", commitGuard });
    expect(commitGuard).not.toHaveBeenCalled();
    scratchBlockerEnteredGate.release();
    await scratchBlocker;
    await expect(scratchWrite).rejects.toThrow("authority closed");
    expect(readCronJobScratchState(storePath, job.id)).toEqual({ currentRevision: 0 });

    const removeBlockerEnteredGate = createEnteredGate();
    const removeBlocker = updateWithPrecondition(state, job.id, {}, removeBlockerEnteredGate.wait);
    await removeBlockerEnteredGate.entered;
    const removal = remove(state, job.id, { commitGuard });
    expect(commitGuard).toHaveBeenCalledOnce();
    removeBlockerEnteredGate.release();
    await removeBlocker;
    await expect(removal).rejects.toThrow("authority closed");
    expect(state.store?.jobs.some((entry) => entry.id === job.id)).toBe(true);
    expect(commitGuard).toHaveBeenCalledTimes(2);
  });

  it.each(["add validation", "update precondition"] as const)(
    "captures authority once only after %s succeeds",
    async (boundary) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({ storePath, now: Date.now() });
      const existing =
        boundary === "update precondition"
          ? await add(state, { ...jobInput, name: "original" })
          : undefined;
      const expectUnchanged = () => {
        if (existing) {
          expect(state.store?.jobs[0]?.name).toBe("original");
        } else {
          expect(state.store?.jobs).toEqual([]);
        }
      };
      const commitGuard = vi.fn(expectUnchanged);
      const captureRuntimeAuthority = vi.fn(() => undefined);
      const options = { commitGuard, captureRuntimeAuthority };
      const mutate = (valid: boolean) =>
        existing
          ? updateWithPrecondition(
              state,
              existing.id,
              { name: "updated" },
              () => {
                if (!valid) {
                  throw new Error("revision conflict");
                }
              },
              options,
            )
          : add(
              state,
              {
                ...jobInput,
                name: "invalid",
                schedule: { kind: "cron", expr: valid ? "0 0 * * *" : "0 0 30 2 *" },
              },
              options,
            );

      await expect(mutate(false)).rejects.toThrow(
        existing ? "revision conflict" : /no upcoming run time/,
      );
      expect(commitGuard).not.toHaveBeenCalled();
      expect(captureRuntimeAuthority).not.toHaveBeenCalled();
      expectUnchanged();

      const job = await mutate(true);
      expect(commitGuard).toHaveBeenCalled();
      expect(captureRuntimeAuthority).toHaveBeenCalledOnce();
      if (existing) {
        expect(state.store?.jobs[0]?.name).toBe("updated");
        expect((await loadCronStore(storePath)).jobs[0]).toEqual(state.store?.jobs[0]);
      } else {
        expect(state.store?.jobs).toHaveLength(1);
        expect(job.state.nextRunAtMs).toBeGreaterThan(state.deps.nowMs());
        expect((await loadCronStore(storePath)).jobs.map(({ id }) => id)).toEqual([job.id]);
      }
    },
  );

  it("stores final-surface provenance privately and never synthesizes it from the default marker", async () => {
    const { storePath } = await makeStorePath();
    const state = createOkIsolatedCronState({ storePath, now: Date.now() });
    const proven = await add(
      state,
      {
        ...jobInput,
        name: "proven",
        payload: {
          kind: "agentTurn" as const,
          message: "run",
          toolsAllow: ["notes__read"],
          toolsAllowIsDefault: true,
        },
      },
      {
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "unknown" },
        },
      },
    );
    expect(proven.toolsAllowProvenance).toEqual({
      version: 1,
      source: "final-executable-surface",
      callerOrigin: { kind: "unknown" },
    });

    const legacy = await add(state, {
      ...jobInput,
      name: "legacy-default",
      payload: {
        kind: "agentTurn",
        message: "run",
        toolsAllow: ["notes__read"],
        toolsAllowIsDefault: true,
      },
    });
    expect(legacy.toolsAllowProvenance).toBeUndefined();
    const stored = await loadCronStore(storePath);
    expect(stored.jobs.find((job) => job.id === proven.id)?.toolsAllowProvenance).toEqual(
      proven.toolsAllowProvenance,
    );
    expect(stored.jobs.find((job) => job.id === legacy.id)?.toolsAllowProvenance).toBeUndefined();

    const routine = await update(state, proven.id, { description: "keep" });
    expect(routine.toolsAllowProvenance).toEqual(proven.toolsAllowProvenance);
    const explicit = await update(state, proven.id, {
      payload: { kind: "agentTurn", toolsAllow: ["read"] },
    });
    expect(explicit.toolsAllowProvenance).toBeUndefined();
  });

  it.each(["update", "declarative"] as const)(
    "stamps, preserves, replaces, and clears runtime authority through %s",
    async (mode) => {
      const { storePath } = await makeStorePath();
      const state = createOkIsolatedCronState({
        storePath,
        now: Date.now(),
        triggersEnabled: mode === "update",
      });
      const baseAuthority = {
        version: 1 as const,
        runtimeId: "codex",
        namespace: "codex.apps",
        payload: { apps: [{ id: "calendar" }] },
      };
      const input = {
        ...jobInput,
        ...(mode === "declarative" ? { declarationKey: "plugin:test:runtime-authority" } : {}),
        payload: { ...jobInput.payload, toolsAllow: ["*"] },
      };
      const result = await add(state, input, { captureRuntimeAuthority: () => baseAuthority });
      const job = mode === "declarative" ? requireDeclarativeAddResult(result).job : result;
      const mutate = async (
        description: string,
        toolsAllow?: string[],
        options?: Pick<CronAddOptions, "commitGuard" | "captureRuntimeAuthority">,
      ) => {
        if (mode === "update") {
          return await update(
            state,
            job.id,
            {
              description,
              ...(toolsAllow === undefined ? {} : { payload: { kind: "agentTurn", toolsAllow } }),
            },
            options,
          );
        }
        return requireDeclarativeAddResult(
          await add(
            state,
            {
              ...input,
              description,
              payload: { ...jobInput.payload, ...(toolsAllow === undefined ? {} : { toolsAllow }) },
            },
            options,
          ),
        ).job;
      };
      expect(job.runtimeAuthority).toEqual(baseAuthority);
      if (mode === "update") {
        const routine = await mutate("preserve");
        expect(routine.runtimeAuthority).toEqual(baseAuthority);
      }
      const commitGuard = vi.fn(() => {
        expect(state.store?.jobs.find((entry) => entry.id === job.id)?.runtimeAuthority).toEqual(
          baseAuthority,
        );
      });
      const validated = await mutate("validated", undefined, { commitGuard });
      expect(commitGuard).toHaveBeenCalled();
      expect(validated.runtimeAuthority).toEqual(baseAuthority);

      const explicit = await mutate("new tool cap", ["read"]);
      expect(explicit.runtimeAuthority).toBeUndefined();
      expect(explicit.runtimeAuthorityRecoveryRequired).toBe(true);
      if (mode === "update") {
        const persisted = (await loadCronStore(storePath)).jobs.find(
          (entry) => entry.id === job.id,
        );
        expect(persisted?.runtimeAuthority).toBeUndefined();
        expect(persisted?.runtimeAuthorityRecoveryRequired).toBe(true);
      }
      const replacement = { ...baseAuthority, payload: { apps: [{ id: "mail" }] } };
      const replaced = await mutate("recaptured", mode === "declarative" ? ["read"] : undefined, {
        captureRuntimeAuthority: () => replacement,
      });
      expect(replaced.runtimeAuthority).toEqual(replacement);
      expect(replaced.runtimeAuthorityRecoveryRequired).toBeUndefined();
      if (mode === "update") {
        const persisted = (await loadCronStore(storePath)).jobs.find(
          (entry) => entry.id === job.id,
        );
        expect(persisted?.runtimeAuthority).toEqual(replacement);
        expect(persisted?.runtimeAuthorityRecoveryRequired).toBeUndefined();
        const freshEmptyCapture = await mutate("recaptured without runtime authority", undefined, {
          captureRuntimeAuthority: () => undefined,
        });
        expect(freshEmptyCapture.runtimeAuthority).toBeUndefined();
        expect(freshEmptyCapture.runtimeAuthorityRecoveryRequired).toBeUndefined();

        const triggeredTransport = await add(
          state,
          {
            ...jobInput,
            name: "trigger-capped",
            trigger: { script: "return true" },
            payload: { kind: "command", argv: ["true"] },
          },
          { captureRuntimeAuthority: () => baseAuthority },
        );
        expect(triggeredTransport.runtimeAuthority).toEqual(baseAuthority);
        const nonToolRuntime = await update(state, triggeredTransport.id, { trigger: null });
        expect(nonToolRuntime.runtimeAuthority).toBeUndefined();
        expect(nonToolRuntime.runtimeAuthorityRecoveryRequired).toBeUndefined();
        const persistedNonToolRuntime = (await loadCronStore(storePath)).jobs.find(
          (entry) => entry.id === triggeredTransport.id,
        );
        expect(persistedNonToolRuntime?.runtimeAuthority).toBeUndefined();
        expect(persistedNonToolRuntime?.runtimeAuthorityRecoveryRequired).toBeUndefined();
        const persistedAuthorityRow = runOpenClawStateWriteTransaction(({ db }) =>
          db
            .prepare("SELECT job_id FROM cron_job_runtime_authorities WHERE job_id = ?")
            .get(triggeredTransport.id),
        );
        expect(persistedAuthorityRow).toBeUndefined();
      }
    },
  );

  it("stamps trusted and authenticated-account creates", async () => {
    const { storePath } = await makeStorePath();
    const now = Date.parse("2026-07-23T12:00:00.000Z");
    const state = createOkIsolatedCronState({ storePath, now });
    const base = {
      ...jobInput,
      payload: { kind: "agentTurn" as const, message: "run", toolsAllow: ["write"] },
    };

    const trusted = await add(state, { ...base, name: "trusted" });
    expect(trusted.scheduledToolPolicy).toEqual({ version: 1, mode: "trusted" });

    const account = await add(
      state,
      {
        ...base,
        name: "account",
        owner: {
          agentId: "main",
          sessionKey: "agent:main:discord:group:ops",
          accountId: "work",
        },
      },
      {
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:discord:group:ops",
          ownerAccountId: "work",
        },
      },
    );
    expect(account.scheduledToolPolicy).toEqual({
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:main:discord:group:ops",
      ownerAccountId: "work",
    });
  });

  it("keeps routine legacy edits restrictive and adopts authority on an explicit tool edit", async () => {
    const { storePath } = await makeStorePath();
    const now = Date.parse("2026-07-23T12:00:00.000Z");
    const state = createOkIsolatedCronState({ storePath, now });
    const created = await add(state, {
      ...jobInput,
      name: "legacy",
      owner: {
        agentId: "main",
        sessionKey: "agent:main:discord:group:ops",
        accountId: "work",
      },
      payload: { ...jobInput.payload, toolsAllow: ["write"] },
    });
    const legacy = structuredClone(created);
    delete legacy.scheduledToolPolicy;
    await writeCronStoreSnapshot({ storePath, jobs: [legacy] });
    expect((await loadCronStore(storePath)).jobs[0]?.scheduledToolPolicy).toBeUndefined();

    const routine = await update(state, created.id, { description: "routine" });
    expect(routine.scheduledToolPolicy).toBeUndefined();

    const reauthorized = await update(
      state,
      created.id,
      { payload: { kind: "agentTurn", toolsAllow: ["write"] } },
      {
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:discord:group:ops",
          ownerAccountId: "work",
        },
      },
    );
    expect(reauthorized.scheduledToolPolicy?.mode).toBe("account");
  });
});
