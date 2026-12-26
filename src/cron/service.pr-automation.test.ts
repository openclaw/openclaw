// oxfmt-ignore
import {
  createFixture,
  agentResult,
  accessor,
  replacementSession,
  readRecipeTarget,
} from "./service.pr-automation.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { createGitHubPublicationCoordinator } from "../gateway/github-publication.js";
import { SESSION_ID } from "../gateway/server-methods/requester-cron-authority.test-support.js";
import { sessionMutationHandlers } from "../gateway/server-methods/sessions-mutations.js";
import { createWorkerSessionPlacementStore } from "../gateway/worker-environments/placement-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runEmbeddedAgentMock } from "./isolated-agent/run.test-harness.js";
const patchSession = expectDefined(sessionMutationHandlers["sessions.patch"], "sessions.patch");

it("native read-only edit retains the linked-account refusal for a source-less scheduled bound PR", async () => {
  await using fixture = await createFixture("autoFix", false);
  fixture.creator.context.githubPublicationService = createGitHubPublicationCoordinator({
    placements: createWorkerSessionPlacementStore(),
    getCommittedRuntimeConfig: fixture.creator.context.getRuntimeConfig,
  });
  await fixture.execution.update(fixture.selected.id, {
    trigger: { script: "return { fire: true };" },
    enabled: true,
  });
  runEmbeddedAgentMock.mockImplementation((params) =>
    fixture.modelTools(params, async ({ publication }) => {
      await expect(publication.execute("read-only-control", { action: "edit" })).rejects.toThrow(
        "This channel cannot confirm who you are",
      );
      return agentResult();
    }),
  );
  const event = await fixture.tick();
  expect(event, JSON.stringify(event)).toMatchObject({ status: "ok", error: undefined });
  expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
  expect(fixture.reads).not.toContain("graphql");
});

it.each([false, true])(
  "direct UI enable retains authority after reload (source-less legacy=%s)",
  async (legacy) => {
    await using fixture = await createFixture("autoFix", true, legacy, true);
    const original = fixture.selected;
    if (legacy) {
      expect(fixture.execution.getJob(original.id)?.operatorSource).toBeUndefined();
      await fixture.updateFromUi(false);
      expect(
        (await fixture.creator.read()).find((job) => job.id === original.id)?.operatorSource,
      ).toBeUndefined();
    }
    await fixture.updateFromUi(true);
    const persisted = (await fixture.creator.read()).find((job) => job.id === original.id);
    expect(persisted).toMatchObject({ id: original.id, payload: original.payload });
    expect(persisted?.operatorSource?.source).toMatchObject({
      kind: "gateway",
      snapshot: { sourceIngress: "control-ui" },
    });
    runEmbeddedAgentMock.mockImplementation((params) =>
      fixture.modelTools(params, async () => agentResult()),
    );
    const event = await fixture.tick();
    expect(event, JSON.stringify(event)).toMatchObject({ status: "ok" });
    expect(fixture.reads).toContain("graphql");
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(runEmbeddedAgentMock.mock.calls[0]![0].prompt).toContain(
      `@reviewer: ${fixture.finding.body}`,
    );
    fixture.finding.updatedAt = "2026-11-10T14:00:00Z";
    fixture.revokeDevice();
    expect(await fixture.tick()).toMatchObject({ status: "error" });
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(fixture.execution.getJob(fixture.selected.id)?.enabled).toBe(false);
  },
);

it.each(["closed", "merged"])(
  "removes only the exact current job for a %s PR, retrying a no-op cleanup",
  async (terminal) => {
    await using fixture = await createFixture("autoFix", true, false, true);
    fixture.pr.state = "closed";
    fixture.pr.merged = terminal === "merged";
    await fixture.execution.update(fixture.selected.id, { enabled: true });
    const remove = fixture.execution.remove.bind(fixture.execution);
    const cleanup = vi
      .spyOn(fixture.execution, "remove")
      .mockResolvedValueOnce({ ok: true, removed: false });
    onTestFinished(() => cleanup.mockRestore());
    expect(await fixture.tick()).toMatchObject({ status: "error" });
    expect(fixture.execution.getJob(fixture.selected.id)?.enabled).toBe(true);
    cleanup.mockImplementation(remove);
    await fixture.tick();
    expect(fixture.execution.getJob(fixture.selected.id)).toBeUndefined();
    expect(fixture.execution.getJob(fixture.other.id)).toMatchObject({ enabled: false });
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  },
);

it("cancellation during the native read starts no model and commits no observation", async () => {
  await using fixture = await createFixture("autoFix");
  const read = expectDefined(fixture.nativeRead.getMockImplementation(), "native transport");
  fixture.nativeRead.mockImplementation(async (...args) => {
    const result = await read(...args);
    if (args[0].includes("graphql")) {
      await fixture.execution.update(fixture.selected.id, { enabled: false });
    }
    return result;
  });
  await fixture.execution.update(fixture.selected.id, { enabled: true });
  expect(await fixture.tick()).toMatchObject({ status: "error" });
  expect(fixture.reads).toContain("graphql");
  expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  expect(fixture.triggerState()).toBeUndefined();
  expect(fixture.execution.getJob(fixture.selected.id)?.enabled).toBe(false);
});

it("keeps autoMerge on its independently authorized model route", async () => {
  await using fixture = await createFixture("autoMerge");
  runEmbeddedAgentMock.mockImplementation((params) =>
    fixture.modelTools(params, async () => {
      expect(params.prompt).toContain("Only when every required gate is satisfied");
      return agentResult();
    }),
  );
  await fixture.execution.update(fixture.selected.id, { enabled: true });
  expect(await fixture.tick()).toMatchObject({ status: "ok" });
  expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
  expect(fixture.reads).not.toContain("graphql");
  expect(fixture.triggerState()).toBeUndefined();
});

it("transports direct UI autoFix for only the selected PR across session replacement and disables future effects", async () => {
  await using fixture = await createFixture("autoFix", true, false, true);
  const effectTarget = (number: number) => ({ owner: "fixture-org", repo: "fixture-repo", number });
  const effect41 = effectTarget(41);
  const finalEffect =
    vi.fn<(target: { owner: string; repo: string; number: number }, sessionId: string) => void>();
  runEmbeddedAgentMock.mockImplementation((params) =>
    fixture.modelTools(params, async () => {
      const { owner, repo, number } = readRecipeTarget(params.prompt);
      finalEffect({ owner, repo, number }, params.sessionId);
      return agentResult();
    }),
  );
  await fixture.execution.update(fixture.selected.id, { enabled: true });
  expect(await fixture.tick()).toMatchObject({ jobId: fixture.selected.id, status: "ok" });
  expect(finalEffect.mock.calls).toEqual([[effect41, SESSION_ID]]);
  await fixture.seed(replacementSession);
  fixture.finding.body = "New feedback after conversation replacement";
  fixture.finding.updatedAt = "2026-11-10T12:00:00Z";
  const replacementEvent = await fixture.tick();
  expect(replacementEvent, JSON.stringify(replacementEvent)).toMatchObject({
    jobId: fixture.selected.id,
    status: "ok",
  });
  expect(finalEffect.mock.calls[1]).toEqual([effect41, replacementSession]);
  await fixture.execution.update(fixture.selected.id, { enabled: false });
  await fixture.execution.update(fixture.other.id, { enabled: true });
  expect(await fixture.tick()).toMatchObject({
    jobId: fixture.other.id,
    status: "error",
    error: expect.stringContaining("not this session"),
  });
  expect(finalEffect.mock.calls).toEqual([
    [effect41, SESSION_ID],
    [effect41, replacementSession],
  ]);
  expect(fixture.execution.getJob(fixture.selected.id)?.enabled).toBe(false);
  expect((await fixture.add({ ...fixture.target, sessionId: replacementSession })).id).toBe(
    fixture.selected.id,
  );
});

it.each([false, true])(
  "existing archive API checks the scheduled recipe's exact identity (replaced=%s)",
  async (replaced) => {
    const fixture = await createFixture("autoArchive", false);
    const respond = vi.fn();
    const releaseCore = createDeferredCore();
    const releaseArchiveEffects = createDeferredCore();
    let archiveUpdated = false;
    const cron = fixture.creator.context.cron;
    const updateWithPrecondition = cron.updateWithPrecondition.bind(cron);
    const archiveUpdate = !replaced
      ? vi.spyOn(cron, "updateWithPrecondition").mockImplementation(async (...args) => {
          const result = await updateWithPrecondition(...args);
          archiveUpdated = true;
          await releaseArchiveEffects.promise;
          return result;
        })
      : undefined;
    let archiveRequest: Promise<void> | undefined;
    runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
      const target = readRecipeTarget(params.prompt);
      const patch = {
        key: target.sessionKey,
        expectedSessionId: expectDefined(target.sessionId, "archive incarnation"),
        archived: true,
      };
      archiveRequest = Promise.resolve(
        patchSession({ ...fixture.rpc("sessions.patch", patch), respond }),
      );
      await archiveRequest;
      if (!replaced) {
        await releaseCore.promise;
      }
      return agentResult();
    });
    try {
      if (replaced) {
        await fixture.seed(replacementSession);
      }
      await fixture.execution.update(fixture.selected.id, { enabled: true });
      const tick = await fixture.startTick();
      if (replaced) {
        expect(await tick.finished).toMatchObject({ jobId: fixture.selected.id, status: "ok" });
      } else {
        await vi.waitFor(() => expect(archiveUpdated).toBe(true), { timeout: 10_000 });
      }
      releaseArchiveEffects.resolve();
      expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
      await expectDefined(archiveRequest, "archive request");
      const stored = accessor.loadSessionEntry(fixture.sessionRef);
      if (replaced) {
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ details: { reason: "session-changed" } }),
        );
        expect(stored).toMatchObject({ sessionId: replacementSession });
        expect(stored?.archivedAt).toBeUndefined();
      } else {
        expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
        expect(stored).toMatchObject({ sessionId: SESSION_ID, archivedAt: expect.any(Number) });
        const stopped = vi.fn();
        const teardown = fixture.stop().then(stopped);
        expect((await fixture.creator.read()).every((job) => !job.enabled)).toBe(true);
        expect(stopped).not.toHaveBeenCalled();
        releaseCore.resolve();
        await teardown;
        expect(stopped).toHaveBeenCalledOnce();
        await vi.waitFor(async () =>
          expect(
            (await fixture.creator.read()).find((job) => job.id === fixture.selected.id),
          ).toMatchObject({
            id: fixture.selected.id,
            enabled: false,
            state: { lastRunStatus: "error", lastError: "Cron job disabled by operator." },
          }),
        );
      }
      await tick.core;
    } finally {
      releaseArchiveEffects.resolve();
      releaseCore.resolve();
      await fixture.stop();
      archiveUpdate?.mockRestore();
    }
  },
);
