import { createIdentityFromStatus } from "@openclaw/acp-core/runtime/session-identity";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { readAcpSessionEntryAsync } from "../runtime/session-meta.js";
import {
  readDurableAcpSignals,
  withAcpCancellationFixture,
} from "./manager.cancel-session.worker.test-support.js";
import {
  cancelSession,
  createGate,
  holdEnsure,
  holdMetadataWrite,
  expectSuccessor,
  locatorSessionKey,
  expectNoRuntimeEffects,
  memoryGuard,
  observeControlRead,
  replaceRuntime,
  runtimeHandle,
  startTurn,
} from "./manager.cancellation-locator.test-support.js";
import { stopAcpControllerTurns } from "./manager.controller-test-support.js";
import { DEFAULT_DEPS } from "./manager.types.js";

it("preserves replacement metadata when a cancelled late handle fails its applied-model policy", async () => {
  await withAcpCancellationFixture(async (f) => {
    await replaceRuntime(f, {
      runtimeSessionName: "retained-runtime",
      runtimeOptions: { model: "fixture/allowed" },
    });
    const authority = createTestOperatorAuthority({
      profileId: "fixture-operator",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg: f.target.cfg,
        policy: { allow: ["fixture/allowed"] },
        manifestPlugins: [],
      }),
    });
    const admission = prepareSystemAgentRunAdmission(
      f.target.cfg,
      "policy-locator",
      "main",
      "test",
      undefined,
      authority,
    );
    const ensureGate = createGate("ensureGate settled before its controlled boundary");
    const stopAdmitted = createDeferred();
    const publicationGate = createGate("publicationGate settled before its controlled boundary");
    let ensureReturned = false;
    let controlPrepared = false;
    f.ensureSession.mockImplementationOnce(async () => {
      await ensureGate.wait();
      ensureReturned = true;
      return {
        sessionKey: f.target.sessionKey,
        backend: "cancellation-proof",
        runtimeSessionName: "retained-runtime",
        appliedModel: { kind: "applied", model: "fixture/denied" },
      };
    });
    f.getStatus.mockResolvedValue({ agentSessionId: "old-runtime-observation" });
    const reader = observeControlRead(
      () => {
        controlPrepared = true;
      },
      { when: () => ensureReturned, wait: publicationGate.wait },
    );
    const close = vi.spyOn(f.runtime, "close");
    let turnResult: Promise<PromiseSettledResult<void>[]> | undefined;
    let cancelResult: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      const context = await admission.admit("acp");
      const turn = startTurn(f, "policy-locator", {
        admittedRunContext: context,
        text: "late policy locator",
      });
      turnResult = Promise.allSettled([turn]);
      await ensureGate.reached(turnResult);
      const cancellation = stopAcpControllerTurns({
        ...f.target,
        assertActive: () => {
          if (controlPrepared) {
            stopAdmitted.resolve();
          }
        },
      });
      cancelResult = Promise.allSettled([cancellation]);
      await awaitGateBeforeSettlement(
        stopAdmitted.promise,
        cancelResult,
        "Stop settled before accepting late-handle cleanup.",
      );
      ensureGate.open();
      await publicationGate.reached(turnResult);
      expect(f.runTurn).not.toHaveBeenCalled();
      const successorIdentity = createIdentityFromStatus({
        status: { agentSessionId: "successor-agent" },
        now: 200,
      });
      await replaceRuntime(f, { identity: successorIdentity });
      publicationGate.open();
      await Promise.all([turnResult, cancelResult]);
      expect(await turnResult).toMatchObject([{ status: "rejected" }]);
      await expectSuccessor(f, { identity: successorIdentity });
      expect(readDurableAcpSignals(f, "policy-locator")).toEqual([]);
      expectNoRuntimeEffects(f, close);
    } finally {
      ensureGate.open();
      publicationGate.open();
      await Promise.allSettled([turnResult, cancelResult]);
      reader.mockRestore();
      close.mockRestore();
      admission.close();
    }
  });
});

it.each(["current", "unreadable"])(
  "reports an unsaved idle cancellation handle when ownership is %s",
  async (owner) => {
    await withAcpCancellationFixture(async (f) => {
      const candidate = runtimeHandle(f, "normalized-runtime");
      f.ensureSession.mockResolvedValueOnce(candidate);
      const close = vi.spyOn(f.runtime, "close");
      const writeError = new Error("read only");
      const write = vi
        .spyOn(DEFAULT_DEPS, "upsertSessionMetaForControl")
        .mockRejectedValueOnce(writeError);
      const reader = observeControlRead(undefined, {
        when: () => owner === "unreadable" && write.mock.calls.length > 0,
        wait: async () => {
          throw new Error("Read failed after write");
        },
      });
      try {
        await expect(cancelSession(f, "idle-cancel")).rejects.toMatchObject({
          detailCode: "ACP_METADATA_WRITE_FAILED",
          cause: writeError,
        });
        if (owner === "current") {
          expect(close).toHaveBeenCalledExactlyOnceWith({
            handle: expect.objectContaining(candidate),
            reason: "ensure-meta-failed",
          });
        } else {
          expect(close).not.toHaveBeenCalled();
        }
        expect(f.cancel).not.toHaveBeenCalled();
        expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
        expect((await readAcpSessionEntryAsync(f.target))?.acp?.runtimeSessionName).toBe(
          "retained-runtime",
        );
      } finally {
        reader.mockRestore();
        write.mockRestore();
        close.mockRestore();
      }
    });
  },
);

it("preserves a durable replacement while cold cancellation ensure normalizes its handle", async () => {
  await withAcpCancellationFixture(
    async (f) => {
      const ensureGate = createGate("ensureGate settled before its controlled boundary");
      holdEnsure(f, ensureGate, "normalized-runtime");
      const close = vi.spyOn(f.runtime, "close");
      const cancellation = cancelSession(f, "cold-ensure-replacement");
      const result = Promise.allSettled([cancellation]);
      try {
        await ensureGate.reached(result);
        await replaceRuntime(f);
        ensureGate.open();
        const outcomes = await result;
        await expectSuccessor(f);
        expect(outcomes).toMatchObject([{ status: "rejected" }]);
        expect(f.ensureSession).toHaveBeenCalledOnce();
        expect(f.cancel).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
      } finally {
        ensureGate.open();
        await result;
        close.mockRestore();
      }
    },
    {
      sessionKey: "agent:main:acp:cold-locator",
    },
  );
});

it.each([
  ["durable", "ensure"],
  ["durable", "failed save"],
  ["durable", "metadata-write"],
  ["incognito", "metadata-write"],
] as const)(
  "joins %s cancelled setup at %s without publishing an uncommitted handle",
  async (sourceKind, boundary) => {
    await withAcpCancellationFixture(
      async (f) => {
        const assertMemoryCurrent = memoryGuard(f, sourceKind);
        const normalizationGate = createGate(
          "normalizationGate settled before its controlled boundary",
        );
        const admitted = createDeferred();
        f.ensureSession.mockImplementationOnce(async () => {
          if (boundary !== "metadata-write") {
            await normalizationGate.wait();
          }
          return runtimeHandle(f, "normalized-runtime");
        });
        const writer =
          boundary === "metadata-write" ? holdMetadataWrite(normalizationGate) : undefined;
        const failedSave =
          boundary === "failed save"
            ? vi
                .spyOn(DEFAULT_DEPS, "upsertSessionMetaForControl")
                .mockRejectedValueOnce(new Error("read only"))
            : undefined;
        let controlPrepared = false;
        const reader = observeControlRead(() => {
          controlPrepared = true;
        });
        const close = vi.spyOn(f.runtime, "close");
        let turnSettled = false;
        let cancelSettled = false;
        const turn = startTurn(f, "delayed-normalization", {
          text: "delayed normalization",
        });
        const turnResult = Promise.allSettled([turn]).then((result) => {
          turnSettled = true;
          return result;
        });
        let cancelResult: Promise<PromiseSettledResult<void>[]> | undefined;
        try {
          await normalizationGate.reached(turnResult);
          expect((await readAcpSessionEntryAsync(f.target))?.acp?.runtimeSessionName).toBe(
            "retained-runtime",
          );
          expect(f.runTurn).not.toHaveBeenCalled();
          const cancellation = stopAcpControllerTurns({
            ...f.target,
            assertActive: () => {
              if (controlPrepared) {
                admitted.resolve();
              }
            },
          });
          cancelResult = Promise.allSettled([cancellation]).then((result) => {
            cancelSettled = true;
            return result;
          });
          await awaitGateBeforeSettlement(
            admitted.promise,
            cancelResult,
            "Stop settled before delayed-write cancellation admission.",
          );
          if (!failedSave) {
            await replaceRuntime(f);
          }
          expect([turnSettled, cancelSettled]).toEqual([false, false]);
          normalizationGate.open();
          await Promise.all([turnResult, cancelResult]);
          expect([turnSettled, cancelSettled]).toEqual([true, true]);
          if (failedSave) {
            expect(failedSave).toHaveBeenCalledOnce();
            expect(close).toHaveBeenCalledExactlyOnceWith({
              handle: expect.objectContaining(runtimeHandle(f, "normalized-runtime")),
              reason: "ensure-meta-failed",
            });
            expect(f.runTurn).not.toHaveBeenCalled();
            expect(f.cancel).not.toHaveBeenCalled();
            expect((await readAcpSessionEntryAsync(f.target))?.acp?.runtimeSessionName).toBe(
              "retained-runtime",
            );
          } else {
            await expectSuccessor(f);
            expect(readDurableAcpSignals(f, "delayed-normalization")).toEqual([]);
            expectNoRuntimeEffects(f, close);
          }
          assertMemoryCurrent();
        } finally {
          normalizationGate.open();
          await Promise.allSettled([turnResult, cancelResult]);
          reader.mockRestore();
          writer?.mockRestore();
          failedSave?.mockRestore();
          close.mockRestore();
        }
      },
      {
        sessionKey: locatorSessionKey(sourceKind, "delayed-normalization"),
      },
    );
  },
);
