import fsp, { symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { usePreparedGatewayShellPath } from "../../infra/gateway-shell-path.test-support.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
} from "../../state/user-profile-writes.js";
import { getOperatorApprovalDetailed } from "../operator-approval-store.js";
import {
  approvedStreamJob,
  expectIndependentExecApproval,
  withStreamApprovalFixture,
} from "./cron-stream-approval.integration.test-support.js";
import {
  SESSION,
  SESSION_ID,
  CREATOR,
  stateDir,
  cron,
  installRequesterCronAuthorityTestHooks,
} from "./requester-cron-authority.test-support.js";

// mock-isolation: The approval boundary uses Gateway exec without attached-node inventory.
vi.mock("../../agents/node-exec-availability.js", () => ({
  loadNodeExecAvailability: async () => ({ cacheKey: "no-nodes", isAvailable: () => false }),
}));
// mock-isolation: Approval tests use captured sandbox facts without contacting a real Docker daemon.
vi.mock("../../agents/sandbox/docker-persistent-target.js", () => ({
  assertDockerPersistentTargetCurrent: async () => ({ id: "docker" }),
  readDockerPersistentContainer: async () => ({
    kind: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
  }),
}));

installRequesterCronAuthorityTestHooks();

const expectedApproval = (approvalId: string) => ({
  approvalId,
  decision: "allow-once",
  source: "operator",
  message: expect.stringMatching(/human operator approved[\s\S]*identity is not supplied/i),
});

describe("agent stream approval through the automation tool", () => {
  usePreparedGatewayShellPath();

  it.each([
    { invalid: "shape", schedule: undefined, message: /invalid cron.add params/ },
    {
      invalid: "past schedule",
      schedule: { kind: "at", at: "2000-01-01T00:00:00.000Z" },
      message: /That time is in the past \(2000-01-01T00:00:00\.000Z\)\. Choose a time after/,
    },
    {
      invalid: "far-future schedule",
      schedule: { kind: "at", at: "2100-01-01T00:00:00.000Z" },
      message: /is more than 10 years away\. Choose an earlier date and time\./,
    },
  ] as const)(
    "allows correction after a server $invalid rejection, then honors actual denial",
    async ({ schedule, message }) => {
      await withStreamApprovalFixture(async ({ add, read, deliveries, takeApproval, decide }) => {
        const job = schedule
          ? { ...approvedStreamJob(), schedule }
          : { schedule: { kind: "stream", command: "tail -F example.log" }, task: "watch" };
        await expect(add(job)).rejects.toThrow(message);
        expect(deliveries).toEqual([]);
        expect(await read()).toEqual([]);
        const corrected = add();
        const request = await takeApproval(corrected);
        await decide(request.id, "deny");
        expect(await corrected).toMatchObject({ details: { outcome: "operator-denied" } });
        expect(await read()).toEqual([]);
      });
    },
  );

  it("allows a corrected disable after server validation rejection", async () => {
    await withStreamApprovalFixture(
      async ({ add, updateJob, read }) => {
        await add();
        const original = expectDefined((await read())[0], "saved watcher");
        await expect(
          updateJob(original.id, {
            enabled: false,
            schedule: { kind: "at", at: "2000-01-01T00:00:00.000Z" },
          }),
        ).rejects.toThrow(/past/);
        expect((await read())[0]).toMatchObject({ id: original.id, enabled: true });
        await updateJob(original.id, { enabled: false });
        expect((await read())[0]).toMatchObject({ id: original.id, enabled: false });
      },
      { ask: "off" },
    );
  });

  it.each([false, true])(
    "removes only the captured watcher without another question (definition changed=%s)",
    async (changed) => {
      await withStreamApprovalFixture(
        async ({ add, updateJob, tools, read }) => {
          await add();
          const original = expectDefined((await read())[0], "saved watcher");
          const remove = cron.remove.bind(cron);
          const mutation = vi.spyOn(cron, "remove").mockImplementationOnce(async (...args) => {
            if (changed) {
              await updateJob(original.id, { name: "Changed during preparation" });
            }
            return await remove(...args);
          });
          try {
            const removal = tools.invoke(AUTOMATIONS_TOOL_NAME, {
              action: "remove",
              jobId: original.id,
            });
            if (changed) {
              await expect(removal).rejects.toMatchObject({
                code: "INVALID_REQUEST",
                details: { code: "CRON_JOB_CHANGED" },
              });
              expect((await read())[0]).toMatchObject({
                id: original.id,
                name: "Changed during preparation",
              });
            } else {
              await expect(removal).resolves.toMatchObject({ details: { removed: true } });
              expect(await read()).toEqual([]);
            }
            expect(mutation).toHaveBeenCalledOnce();
          } finally {
            mutation.mockRestore();
          }
        },
        { ask: "off" },
      );
    },
  );

  it.each(["allow-once", "deny"] as const)(
    "carries the admitted sandbox through %s without creating a host stream",
    async (decision) => {
      await withStreamApprovalFixture(
        async ({ add, read, takeApproval, decide, runSandboxShell }) => {
          const create = add({
            ...approvedStreamJob(),
            schedule: { kind: "stream", command: ["python3", "watch.py"], cwd: "/workspace" },
          });
          const request = await takeApproval(create);
          expect(request.request).toMatchObject({
            host: "sandbox",
            cwd: "/workspace",
            commandArgv: ["python3", "watch.py"],
          });
          expect(request.request.warningText).toContain("fresh Docker container");
          expect(await read()).toEqual([]);
          await decide(request.id, decision);
          expect(runSandboxShell).not.toHaveBeenCalled();
          if (decision === "deny") {
            expect(await create).toMatchObject({
              details: {
                code: "CRON_STREAM_APPROVAL_ENDED",
                saved: false,
                action: "add",
                approvalId: request.id,
                outcome: "operator-denied",
              },
            });
            expect(await read()).toEqual([]);
          } else {
            expect(await create).toMatchObject({
              details: {
                streamExecutionHost: "sandbox",
                streamExecutionApproval: expectedApproval(request.id),
              },
            });
            expect(await read()).toMatchObject([
              {
                schedule: { kind: "stream" },
                streamSandbox: {
                  backendId: "docker",
                  sessionKey: SESSION,
                  configLabel: "fixture-config",
                  containerWorkdir: "/workspace",
                },
              },
            ]);
          }
        },
        { sandbox: true },
      );
    },
  );

  it("rejects sandbox image tag replacement while the user considers the question", async () => {
    await withStreamApprovalFixture(
      async ({ add, read, takeApproval, decide, changeSandboxImage, runSandboxShell }) => {
        const create = add({
          ...approvedStreamJob(),
          schedule: { kind: "stream", command: ["python3", "watch.py"], cwd: "/workspace" },
        });
        const outcome = create.then(
          () => true,
          () => false,
        );
        const request = await takeApproval(create);
        changeSandboxImage();
        await decide(request.id, "allow-once");
        expect(await outcome).toBe(false);
        expect(await read()).toEqual([]);
        expect(runSandboxShell).not.toHaveBeenCalled();
      },
      { sandbox: true },
    );
  });

  it("creates only after consent and asks again when the creator reactivates or changes its watcher", async () => {
    await withStreamApprovalFixture(
      async ({ add, updateJob, tools, read, manager, takeApproval, decide, deliveries }) => {
        const create = add({ ...approvedStreamJob(), declarationKey: "fixture:approved-stream" });
        const request = await takeApproval(create);
        expect(request.request).toMatchObject({
          host: "gateway",
          sessionKey: SESSION,
          sessionId: SESSION_ID,
          allowedDecisions: ["allow-once", "deny"],
          streamProposal: { name: "App log watcher", operation: "add" },
        });
        const durableApproval = await getOperatorApprovalDetailed({ id: request.id });
        expect(durableApproval).toMatchObject({
          outcome: "found",
          record: {
            source: { agentId: "main", sessionKey: SESSION, sessionId: SESSION_ID },
            presentation: { streamProposal: request.request.streamProposal },
          },
        });
        expect(request.request.command).toContain(process.execPath);
        expect(request.request.warningText).toMatch(/restart/i);
        expect(request.request.warningText).toMatch(/disabled|deleted/i);
        expect(await read()).toEqual([]);
        const concurrentCreate = add({
          ...approvedStreamJob(),
          declarationKey: "fixture:approved-stream",
        });
        const concurrentRequest = await takeApproval(concurrentCreate);
        await decide(request.id, "allow-once");
        const created = await create;
        await decide(concurrentRequest.id, "allow-once");
        const unchanged = await concurrentCreate;
        expect(created).toMatchObject({
          details: {
            created: true,
            job: { streamExecutionHost: "gateway" },
            streamExecutionApproval: expectedApproval(request.id),
          },
        });
        expect(unchanged).toMatchObject({ details: { created: false, updated: false } });
        expect(unchanged).not.toHaveProperty("details.streamExecutionApproval");
        expect(manager.getLocalSnapshot(concurrentRequest.id)?.consumedDecision).toBeUndefined();
        const stored = expectDefined((await read())[0], "approved stream");
        expect(request.request.warningText).toContain(`Watcher ID: ${JSON.stringify(stored.id)}.`);
        expect(stored).toMatchObject({
          enabled: true,
          schedule: approvedStreamJob().schedule,
          scheduledToolPolicy: { mode: "account", ownerSessionKey: SESSION },
        });
        expect(await manager.consumeAllowOnce(request.id)).toBe(false);
        expect(stored).not.toHaveProperty("streamExecutionApproval");
        for (const action of ["list", "get"] as const) {
          const result = await tools.invoke(AUTOMATIONS_TOOL_NAME, { action, jobId: stored.id });
          expect(JSON.stringify(result)).toContain(stored.id);
          expect(result).not.toHaveProperty("details.streamExecutionApproval");
          expect(result).toMatchObject({
            details:
              action === "get"
                ? { streamExecutionHost: "gateway" }
                : {
                    jobs: expect.arrayContaining([
                      expect.objectContaining({ id: stored.id, streamExecutionHost: "gateway" }),
                    ]),
                  },
          });
        }
        const operatorJob = await cron.add({
          name: "Private operator watcher",
          enabled: true,
          schedule: approvedStreamJob().schedule,
          sessionTarget: "main",
          wakeMode: "next-heartbeat",
          payload: { kind: "systemEvent", text: "Operator-only stream" },
        });
        const listed = await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "list" });
        expect(JSON.stringify(listed)).toContain(stored.id);
        expect(JSON.stringify(listed)).toContain(operatorJob.id);
        const disabled = await updateJob(stored.id, {
          name: "Renamed log watcher",
          enabled: false,
        });
        expect(disabled).not.toHaveProperty("details.streamExecutionApproval");
        expect((await read())[0]).toMatchObject({ name: "Renamed log watcher", enabled: false });
        expect(deliveries).toHaveLength(2);
        for (const patch of [
          { enabled: true },
          { state: { streamRestartExhausted: false } },
          {
            schedule: { ...approvedStreamJob().schedule, command: [process.execPath, "--version"] },
          },
        ]) {
          const before = await read();
          const update = updateJob(stored.id, patch);
          const next = await takeApproval(update);
          expect(next.id).not.toBe(request.id);
          expect(next.request.sessionId).toBe(SESSION_ID);
          expect(next.request.warningText).toContain(`Watcher ID: ${JSON.stringify(stored.id)}.`);
          expect(await getOperatorApprovalDetailed({ id: next.id })).toMatchObject({
            outcome: "found",
            record: { source: { agentId: "main", sessionKey: SESSION, sessionId: SESSION_ID } },
          });
          expect(await read()).toEqual(before);
          await decide(next.id, "allow-once");
          expect(await update).toMatchObject({
            details: {
              id: stored.id,
              streamExecutionApproval: expectedApproval(next.id),
            },
          });
          expect(await manager.consumeAllowOnce(next.id)).toBe(false);
        }
        expect((await read())[0]).toMatchObject({
          enabled: true,
          schedule: { command: [process.execPath, "--version"] },
        });
        await updateJob(stored.id, { enabled: false });
        const beforeDeniedActivation = await read();
        const deniedActivation = updateJob(stored.id, { enabled: true });
        const declined = await takeApproval(deniedActivation);
        await decide(declined.id, "deny");
        expect(await deniedActivation).toMatchObject({
          details: {
            saved: false,
            action: "update",
            approvalId: declined.id,
            outcome: "operator-denied",
            message: expect.stringContaining("existing watcher unchanged"),
          },
        });
        expect(await read()).toEqual(beforeDeniedActivation);
        const nextActivation = updateJob(stored.id, { enabled: true });
        const nextRequest = await takeApproval(nextActivation);
        expect(nextRequest.id).not.toBe(declined.id);
        await decide(nextRequest.id, "deny");
        expect(await nextActivation).toMatchObject({ details: { saved: false } });
        expect(await read()).toEqual(beforeDeniedActivation);
        expect(deliveries).toHaveLength(7);
      },
    );
  });

  it.each(["reactivate", "reactivate someone else's", "replace source"] as const)(
    "commits one approved %s from a Control UI management turn",
    async (change) => {
      const owner =
        change === "reactivate someone else's"
          ? (await ensureCanonicalUserProfileForEmail("stream-owner@example.test")).id
          : undefined;
      await withStreamApprovalFixture(
        async ({ add, updateJob, read, takeApproval, decide, setPolicy, deliveries }) => {
          await add();
          const created = expectDefined((await read())[0], "unattended stream");
          if (change !== "replace source") {
            await updateJob(created.id, { enabled: false });
          }
          if (owner) {
            await cron.update(created.id, { ownerProfileId: owner });
          }
          const stored = expectDefined((await read())[0], "paused stream");
          expect(stored.ownerProfileId).toBe(owner ?? CREATOR.id);
          await setPolicy("full", "always");
          const patch =
            change !== "replace source"
              ? { enabled: true }
              : {
                  schedule: {
                    ...approvedStreamJob().schedule,
                    command: [process.execPath, "--version"],
                  },
                };
          const update = updateJob(stored.id, patch);
          const request = await takeApproval(update);
          await decide(request.id, "allow-once");
          const outcome = await Promise.race([
            update.then((result) => ({ kind: "committed" as const, result })),
            takeApproval(update).then((repeated) => ({ kind: "repeated" as const, repeated })),
          ]);
          if (outcome.kind === "repeated") {
            await decide(outcome.repeated.id, "deny");
            await update;
          }
          expect(outcome.kind).toBe("committed");
          expect(deliveries).toHaveLength(1);
          expect((await read())[0]).toMatchObject({ id: stored.id, ...patch });
        },
        { ask: "off", turnSourceChannel: "webchat", controlUiAdmin: true },
      );
    },
  );

  it.each(["deny", "expire", "cancel", "revoke", "auto-review"] as const)(
    "leaves no stream when the pending request ends with %s",
    async (outcome) => {
      await withStreamApprovalFixture(
        async ({ add, tools, read, manager, takeApproval, decide, revokeRun }) => {
          const create = add();
          const settled = create.then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error }),
          );
          const request = await takeApproval(create);
          expect(await read()).toEqual([]);
          if (outcome === "deny") {
            await decide(request.id, "deny");
          } else if (outcome === "expire") {
            await manager.expire(request.id);
          } else if (outcome === "cancel") {
            await manager.forceDenyDetailed(
              request.id,
              "run-aborted",
              { kind: "system", id: null },
              "cancelled",
            );
          } else if (outcome === "auto-review") {
            expect(await manager.resolveAutoReview(request.id)).toBe(true);
          } else {
            revokeRun();
            await vi.waitFor(async () => {
              expect((await manager.getSnapshot(request.id))?.status).toBe("cancelled");
            });
            await expect(decide(request.id, "allow-once")).rejects.toThrow();
          }
          if (outcome === "deny" || outcome === "expire" || outcome === "cancel") {
            expect((await settled).ok).toBe(true);
            expect(await create).toMatchObject({
              details: {
                code: "CRON_STREAM_APPROVAL_ENDED",
                saved: false,
                action: "add",
                approvalId: request.id,
                outcome:
                  outcome === "deny"
                    ? "operator-denied"
                    : outcome === "expire"
                      ? "expired"
                      : "cancelled",
              },
            });
          } else {
            expect((await settled).ok).toBe(false);
            await expect(create).rejects.not.toThrow(/operator declined/i);
          }
          expect(await read()).toEqual([]);
          if (outcome === "deny") {
            await expectIndependentExecApproval({ tools, takeApproval, decide });
          }
          if (outcome !== "revoke") {
            await expect(
              tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "status" }),
            ).resolves.toBeDefined();
          }
          if (outcome === "auto-review") {
            await expect(decide(request.id, "allow-once")).resolves.toEqual({ ok: true });
            expect(manager.getLocalSnapshot(request.id)?.resolutionSource).toBe("auto-review");
          } else {
            expect(await manager.consumeAllowOnce(request.id)).toBe(false);
            await expect(decide(request.id, "allow-once")).rejects.toThrow();
          }
          expect(await read()).toEqual([]);
        },
      );
    },
  );

  it("does not claim user approval for unattended creation or updates", async () => {
    await withStreamApprovalFixture(
      async ({ add, updateJob, read, deliveries }) => {
        const created = await add();
        expect(created).not.toHaveProperty("details.streamExecutionApproval");
        const stored = expectDefined((await read())[0], "unattended stream");
        const updated = await updateJob(stored.id, {
          schedule: { ...approvedStreamJob().schedule, command: [process.execPath, "--version"] },
        });
        expect(updated).not.toHaveProperty("details.streamExecutionApproval");
        expect(deliveries).toEqual([]);
      },
      { ask: "off" },
    );
  });

  it("refuses host-stream mutations when the requester cannot be saved for restart", async () => {
    let savedId = "";
    await withStreamApprovalFixture(
      async ({ add, read }) => {
        await add();
        savedId = expectDefined((await read())[0], "authorized stream").id;
      },
      { ask: "off" },
    );
    await withStreamApprovalFixture(
      async ({ add, updateJob, read, deliveries }) => {
        const before = await read();
        await expect(add()).rejects.toThrow(/original requester|sign-in.*saved/i);
        await expect(
          updateJob(savedId, {
            schedule: { ...approvedStreamJob().schedule, command: [process.execPath, "--version"] },
          }),
        ).rejects.toThrow(/original requester|sign-in.*saved/i);
        expect(await read()).toEqual(before);
        expect(deliveries).toEqual([]);
      },
      { ask: "off", recoverableRequester: false },
    );
  });

  it.each(["personal", "shared token"] as const)(
    "checks the requester before reauthorizing a paused host stream across chats (%s)",
    async (identity) => {
      const email = "stream-owner@example.test";
      const owner =
        identity === "personal"
          ? await ensureCanonicalUserProfileForEmail(email)
          : await ensureCanonicalGatewayOwnerProfile("Stream approval owner");
      const personalRequester = identity === "personal" ? { id: owner.id, email } : undefined;
      let savedId = "";
      await withStreamApprovalFixture(
        async ({ add, updateJob, read }) => {
          await add();
          savedId = expectDefined((await read())[0], "authorized stream").id;
          await updateJob(savedId, { enabled: false });
        },
        { ask: "off", personalChat: "source", personalRequester },
      );
      await withStreamApprovalFixture(
        async ({ updateJob, read, deliveries }) => {
          const before = expectDefined((await read())[0], "paused stream");
          expect(before.enabled).toBe(false);
          expect(before.createdActor).toMatchObject({ type: "human", id: owner.id });
          expect(before.operatorSource?.source.snapshot.profileId).toBe(owner.id);
          if (!personalRequester) {
            await expect(updateJob(savedId, { enabled: true })).rejects.toThrow(
              /cron job not found/i,
            );
            expect(await read()).toEqual([before]);
            expect(deliveries).toEqual([]);
            return;
          }
          await updateJob(savedId, { enabled: true });
          const after = expectDefined((await read())[0], "enabled stream");
          expect(after.enabled).toBe(true);
          expect(after.operatorSource).toEqual(before.operatorSource);
          expect(after.streamOperatorSource).toMatchObject({ profileId: owner.id });
        },
        { ask: "off", personalChat: "edit", personalRequester },
      );
    },
  );

  it("requires a delivered question even when the host fallback permits execution", async () => {
    await withStreamApprovalFixture(
      async ({ add, read, deliveries }) => {
        await expect(add()).rejects.toThrow(/approval|deliver/i);
        expect(deliveries).toHaveLength(1);
        expect(await read()).toEqual([]);
      },
      { deliveryAvailable: false },
    );
  });

  it("refuses a script changed after the user was shown the pending watcher", async () => {
    const scriptPath = path.join(stateDir, "stream-source.js");
    await writeFile(scriptPath, 'console.log("reviewed source");\n');
    await withStreamApprovalFixture(async ({ add, read, takeApproval, decide }) => {
      const job = approvedStreamJob();
      const create = add({
        ...job,
        schedule: { ...job.schedule, command: [process.execPath, scriptPath] },
      });
      const settled = create.then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      const request = await takeApproval(create);
      expect(request.request.command).toContain(scriptPath);
      await writeFile(scriptPath, 'console.log("unreviewed replacement");\n');
      await decide(request.id, "allow-once");
      expect(await settled).toMatchObject({
        ok: false,
        error: expect.objectContaining({ message: expect.stringMatching(/SYSTEM_RUN_DENIED/) }),
      });
      expect(await read()).toEqual([]);
    });
  });

  it.runIf(process.platform !== "win32")(
    "rechecks a retargeted executable after the approved mutation waits for admission",
    async () => {
      const executable = path.join(stateDir, "stream-command");
      const approved = path.join(stateDir, "stream-approved.sh");
      const replacement = path.join(stateDir, "stream-replacement.sh");
      await writeFile(approved, "#!/bin/sh\necho approved\n", { mode: 0o755 });
      await writeFile(replacement, "#!/bin/sh\necho replacement\n", { mode: 0o755 });
      await symlink(approved, executable);
      await withStreamApprovalFixture(async ({ add, read, takeApproval, decide, manager }) => {
        const entered = createDeferred();
        const release = createDeferred();
        const originalAdd = cron.add.bind(cron);
        using _ = vi.spyOn(cron, "add").mockImplementation(async (input, options) => {
          if (options?.streamExecApproval) {
            entered.resolve();
            await release.promise;
          }
          return await originalAdd(input, options);
        });
        const job = approvedStreamJob();
        const create = add({ ...job, schedule: { ...job.schedule, command: [executable] } });
        const settled = create.then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        );
        try {
          const request = await takeApproval(create);
          await decide(request.id, "allow-once");
          await Promise.race([
            entered.promise,
            create.then(() => {
              throw new Error("Stream saved before delayed admission");
            }),
          ]);
          await unlink(executable);
          await symlink(replacement, executable);
          release.resolve();
          expect(await settled).toMatchObject({
            ok: false,
            error: expect.objectContaining({ message: expect.stringMatching(/SYSTEM_RUN_DENIED/) }),
          });
          expect(await read()).toEqual([]);
          expect(manager.getLocalSnapshot(request.id)?.consumedDecision).toBeUndefined();
        } finally {
          release.resolve();
        }
      });
    },
  );

  it("rechecks creator authority after asynchronous physical checks at commit", async () => {
    const scriptPath = path.join(stateDir, "stream-commit-source.js");
    await writeFile(scriptPath, 'console.log("approved source");\n');
    await withStreamApprovalFixture(async ({ add, read, takeApproval, decide, revokeRun }) => {
      const job = approvedStreamJob();
      const create = add({
        ...job,
        schedule: { ...job.schedule, command: [process.execPath, scriptPath] },
      });
      const settled = create.then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      const request = await takeApproval(create);
      const entered = createDeferred();
      const release = createDeferred();
      const readFile = fsp.readFile;
      let reads = 0;
      using _ = vi.spyOn(fsp, "readFile").mockImplementation(async (...args) => {
        if (args[0] === scriptPath && ++reads === 2) {
          entered.resolve();
          await release.promise;
        }
        return await readFile(...args);
      });
      try {
        await decide(request.id, "allow-once");
        await Promise.race([
          entered.promise,
          create.then(() => {
            throw new Error("Stream saved before commit physical checks");
          }),
        ]);
        revokeRun();
        release.resolve();
        expect((await settled).ok).toBe(false);
        expect(await read()).toEqual([]);
      } finally {
        release.resolve();
      }
    });
  });

  it("asks again when the reviewed policy changes before the approval is used", async () => {
    await withStreamApprovalFixture(async ({ add, read, takeApproval, decide, setPolicy }) => {
      const create = add();
      const first = await takeApproval(create);
      await setPolicy("full", "always");
      await decide(first.id, "allow-once");
      const second = await takeApproval(create);
      expect(second.id).not.toBe(first.id);
      expect(await read()).toEqual([]);
      await decide(second.id, "allow-once");
      expect(await create).toMatchObject({
        details: {
          streamExecutionApproval: expectedApproval(second.id),
        },
      });
      expect(await read()).toMatchObject([{ name: "App log watcher", enabled: true }]);
    });
  });

  it.each([
    { change: "exec config", sandbox: false },
    { change: "tool policy", sandbox: false },
    { change: "session permission", sandbox: false },
    { change: "session permission update", sandbox: false },
    { change: "sandbox config", sandbox: true },
    { change: "sandbox workspace", sandbox: true },
    { change: "session sandbox", sandbox: true },
    { change: "inherited tool policy", sandbox: true },
    { change: "unrelated config", sandbox: true },
  ] as const)(
    "rechecks $change after a delivered approval question",
    async ({ change, sandbox }) => {
      await withStreamApprovalFixture(
        async ({ add, updateJob, tools, read, takeApproval, decide, setConfig }) => {
          const job = {
            ...approvedStreamJob(),
            ...(sandbox
              ? {
                  schedule: { kind: "stream", command: ["python3", "watch.py"], cwd: "/workspace" },
                }
              : {}),
          };
          let savedId: string | undefined;
          if (change === "session permission update") {
            const initial = add(job);
            const initialRequest = await takeApproval(initial);
            await decide(initialRequest.id, "allow-once");
            await initial;
            savedId = expectDefined((await read())[0], "created stream").id;
            await updateJob(savedId, { enabled: false });
          }
          const before = await read();
          const mutation = tools.invoke(
            AUTOMATIONS_TOOL_NAME,
            savedId
              ? { action: "update", jobId: savedId, job: { enabled: true } }
              : { action: "add", job },
          );
          const outcome = mutation.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          const request = await takeApproval(mutation);
          expect(await read()).toEqual(before);
          if (change === "exec config") {
            setConfig((current) => ({
              ...current,
              tools: { ...current.tools, exec: { ...current.tools?.exec, security: "deny" } },
            }));
          } else if (change === "tool policy") {
            setConfig((current) => ({
              ...current,
              tools: { ...current.tools, allow: [AUTOMATIONS_TOOL_NAME] },
            }));
          } else if (change === "sandbox config") {
            setConfig((current) => ({
              ...current,
              agents: {
                ...current.agents,
                defaults: { ...current.agents?.defaults, sandbox: { mode: "off" } },
              },
            }));
          } else if (change === "sandbox workspace") {
            setConfig((current) => ({
              ...current,
              agents: {
                ...current.agents,
                defaults: {
                  ...current.agents?.defaults,
                  workspace: path.join(stateDir, "changed-workspace"),
                },
              },
            }));
          } else if (change === "unrelated config") {
            setConfig((current) => ({ ...current, gateway: { ...current.gateway, port: 19001 } }));
          } else {
            replaceSessionEntrySync(
              { sessionKey: SESSION },
              {
                sessionId: SESSION_ID,
                updatedAt: 1,
                lifecycleRevision: "original",
                createdActor: CREATOR,
                ...(change === "session sandbox"
                  ? { sandboxMode: "off" }
                  : change === "inherited tool policy"
                    ? { inheritedToolPolicyVersion: 1, inheritedToolDeny: ["exec"] }
                    : { permissionMode: "read-only" }),
              },
            );
          }
          await Promise.allSettled([decide(request.id, "allow-once")]);
          const settled = await outcome;
          if (change === "unrelated config") {
            if (!settled.ok) {
              throw settled.error;
            }
            expect(await read()).toMatchObject([
              { enabled: true, streamSandbox: { backendId: "docker" } },
            ]);
          } else {
            expect(settled.ok).toBe(false);
            expect(await read()).toEqual(before);
          }
        },
        { sandbox },
      );
    },
  );

  it("asks when policy tightens during validation and refuses a later hard denial", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let hold = true;
    await withStreamApprovalFixture(
      async ({ add, read, takeApproval, decide, setPolicy }) => {
        const create = add();
        const settled = create.then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        );
        try {
          await Promise.race([
            entered.promise,
            create.then(() => {
              throw new Error("Stream mutation completed before service validation");
            }),
          ]);
          await setPolicy("full", "always");
          hold = false;
          release.resolve();
          const request = await takeApproval(create);
          expect(await read()).toEqual([]);
          await setPolicy("deny", "always");
          await decide(request.id, "allow-once");
          expect((await settled).ok).toBe(false);
          expect(await read()).toEqual([]);
        } finally {
          hold = false;
          release.resolve();
        }
      },
      {
        ask: "off",
        listConfiguredChannels: async () => {
          if (hold) {
            entered.resolve();
            await release.promise;
          }
          return [];
        },
      },
    );
  });
});
