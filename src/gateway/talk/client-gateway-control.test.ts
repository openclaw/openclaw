import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  activate,
  controlOptions,
  createControlFixture,
  type ControlOwner,
} from "./client-control-fixture.test-support.js";
import {
  closeTalkClientGatewayControlSession,
  createTalkClientGatewayControlOwner,
} from "./client-gateway-control.js";
import {
  sessionTarget,
  controlContext,
  controlBridge,
} from "./client-gateway-control.test-support.js";
import { createTalkRealtimeRunControlOwner } from "./realtime-run-control.js";
import { cleanupTalkConnection } from "./session-registry.js";
import {
  registerTalkVoiceSession,
  requestTalkVoiceChange,
  resolveTalkVoiceSession,
} from "./voice-selection.js";

function createOwner(options: Parameters<typeof controlOptions>[0]) {
  return createTalkClientGatewayControlOwner(controlOptions(options));
}

type ConsultRunner = Parameters<typeof createTalkClientGatewayControlOwner>[0]["runAgentConsult"];

function consult(owner: ControlOwner, itemId: string, callId: string, question: string) {
  owner.control.onToolCall?.({
    itemId,
    callId,
    name: "openclaw_agent_consult",
    args: { question },
  });
}

function responseEvent(owner: ControlOwner, type: string, responseId: string) {
  owner.control.onEvent?.({ direction: "server", type, responseId });
}

describe("Talk client Gateway control owner", () => {
  function consultBroadcast(
    context: Parameters<typeof createTalkClientGatewayControlOwner>[0]["context"],
  ) {
    return vi.mocked(context.broadcastToConnIds);
  }

  it.each(["success", "failed", "cancelled", "submission failed"] as const)(
    "reports a direct consult's %s lifecycle to its owner without tool content",
    async (outcome) => {
      let turnId: unknown;
      const context = controlContext(vi.fn(), (event) => {
        if (event.type === "turn.started" && "turnId" in event) {
          turnId = event.turnId;
        }
      });
      const broadcast = consultBroadcast(context);
      const submission = createDeferred<undefined>();
      const runToolAgentConsult = vi.fn(async () => {
        if (outcome === "cancelled") {
          throw new DOMException("private cancellation details", "AbortError");
        }
        if (outcome === "failed") {
          throw new Error("private error details");
        }
        return { text: "private result" };
      });
      const { owner, bridge, closeProvider } = createControlFixture({
        voiceSessionId: "voice-consult-lifecycle",
        connId: "conn-consult-owner",
        context,
        runToolAgentConsult,
      });
      bridge.submitToolResult.mockImplementationOnce(() => submission.promise);
      owner.control.bindBridge(bridge);
      await activate(owner, closeProvider);
      try {
        responseEvent(owner, "response.created", "response-observed");
        expect(broadcast).toHaveBeenCalledOnce();
        expect(turnId).toBeTruthy();
        broadcast.mockClear();

        consult(owner, "private-item", "call-observed", "private question");
        const eventEnvelope = (event: { type: string; final?: true; payload: unknown }) => ({
          voiceSessionId: "voice-consult-lifecycle",
          talkEvent: expect.objectContaining({
            sessionId: "voice-consult-lifecycle",
            callId: "call-observed",
            turnId,
            itemId: undefined,
            ...event,
          }),
        });
        expect(broadcast).toHaveBeenNthCalledWith(
          1,
          "talk.event",
          eventEnvelope({ type: "tool.call", payload: {} }),
          new Set(["conn-consult-owner"]),
          { dropIfSlow: true },
        );
        await nextEventLoopTurn();
        expect(bridge.submitToolResult).toHaveBeenCalledOnce();
        expect(broadcast).toHaveBeenCalledOnce();
        expect(bridge.submitToolResult).toHaveBeenCalledWith(
          "call-observed",
          outcome === "failed"
            ? { error: "private error details" }
            : outcome === "cancelled"
              ? expect.objectContaining({ status: "cancelled" })
              : { result: "private result" },
        );
        responseEvent(owner, "response.done", "response-observed");
        expect(broadcast).toHaveBeenLastCalledWith(
          "talk.event",
          expect.objectContaining({ talkEvent: expect.objectContaining({ type: "turn.ended" }) }),
          new Set(["conn-consult-owner"]),
          { dropIfSlow: false },
        );
        broadcast.mockClear();

        if (outcome === "submission failed") {
          submission.reject(new Error("private provider failure"));
        } else {
          submission.resolve(undefined);
        }
        await nextEventLoopTurn();
        expect(broadcast).toHaveBeenCalledExactlyOnceWith(
          "talk.event",
          eventEnvelope({
            type: outcome === "success" ? "tool.result" : "tool.error",
            final: true,
            payload:
              outcome === "success"
                ? { result: { ok: true } }
                : outcome === "cancelled"
                  ? { cancelled: true }
                  : {},
          }),
          new Set(["conn-consult-owner"]),
          { dropIfSlow: false },
        );
        expect(bridge.submitToolResult).toHaveBeenCalledTimes(
          outcome === "submission failed" ? 2 : 1,
        );
      } finally {
        submission.resolve(undefined);
        await owner.close({ preserveRuns: false });
      }
    },
  );

  it.each(["resolved", "rejected"] as const)(
    "retires delivery, not accepted work, when the sideband resets before a consult is %s",
    async (outcome) => {
      const first = createDeferred<{ text: string }>();
      const next = createDeferred<{ text: string }>();
      const runToolAgentConsult = vi
        .fn<Parameters<typeof createTalkClientGatewayControlOwner>[0]["runToolAgentConsult"]>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => next.promise);
      let turnId: unknown;
      const context = controlContext(vi.fn(), (event) => {
        if (event.type === "turn.started" && "turnId" in event) {
          turnId = event.turnId;
        }
      });
      const { owner, bridge, closeProvider } = createControlFixture({
        context,
        voiceSessionId: "voice-reset",
        connId: "conn-reset",
        runToolAgentConsult,
      });
      const broadcast = consultBroadcast(context);
      const reset = () =>
        owner.control.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      owner.control.bindBridge(bridge);
      await activate(owner, closeProvider);
      try {
        responseEvent(owner, "response.created", "before");
        consult(owner, "item-before", "reused", "first question");
        await nextEventLoopTurn();
        const signal = runToolAgentConsult.mock.calls[0]?.[1];
        expect(turnId).toBeTruthy();
        responseEvent(owner, "response.done", "before");
        broadcast.mockClear();

        reset();
        reset();
        expect(signal?.aborted).toBe(false);
        expect(broadcast).toHaveBeenCalledExactlyOnceWith(
          "talk.event",
          {
            voiceSessionId: "voice-reset",
            talkEvent: expect.objectContaining({
              callId: "reused",
              turnId,
              type: "tool.error",
              payload: {},
              final: true,
            }),
          },
          new Set(["conn-reset"]),
          { dropIfSlow: false },
        );

        responseEvent(owner, "response.created", "after");
        consult(owner, "item-after", "reused", "second question");
        await nextEventLoopTurn();
        broadcast.mockClear();
        if (outcome === "resolved") {
          first.resolve({ text: "stale result" });
        } else {
          first.reject(new Error("stale error"));
        }
        await nextEventLoopTurn();
        expect(bridge.submitToolResult).not.toHaveBeenCalled();
        expect(broadcast).not.toHaveBeenCalled();
        next.resolve({ text: "fresh result" });
        await nextEventLoopTurn();
        expect(bridge.submitToolResult).toHaveBeenCalledExactlyOnceWith("reused", {
          result: "fresh result",
        });
        expect(broadcast).toHaveBeenCalledExactlyOnceWith(
          "talk.event",
          expect.objectContaining({
            talkEvent: expect.objectContaining({
              callId: "reused",
              type: "tool.result",
              payload: { result: { ok: true } },
            }),
          }),
          new Set(["conn-reset"]),
          { dropIfSlow: false },
        );
      } finally {
        first.resolve({ text: "unused" });
        next.resolve({ text: "unused" });
        await owner.close({ preserveRuns: false });
      }
    },
  );

  it("submits a consult without a provider turn without inventing Talk events", async () => {
    const { owner, bridge, closeProvider, context } = createControlFixture({
      voiceSessionId: "voice-turnless-consult",
      connId: "conn-consult-owner",
    });
    owner.control.bindBridge(bridge);
    await activate(owner, closeProvider);
    try {
      consult(owner, "item-turnless", "call-turnless", "private question");
      await nextEventLoopTurn();
      expect(bridge.submitToolResult).toHaveBeenCalledExactlyOnceWith("call-turnless", {
        result: "done",
      });
      expect(consultBroadcast(context)).not.toHaveBeenCalled();
    } finally {
      await owner.close();
    }
  });

  it("does not publish an in-flight consult's terminal event after owner replacement", async () => {
    const old = createControlFixture({
      voiceSessionId: "voice-stale-consult",
      connId: "conn-old",
    });
    const replacement = createControlFixture({
      voiceSessionId: "voice-stale-consult",
      connId: "conn-new",
    });
    const submission = createDeferred<undefined>();
    old.bridge.submitToolResult.mockImplementationOnce(() => submission.promise);
    old.owner.control.bindBridge(old.bridge);
    await activate(old.owner, old.closeProvider);
    try {
      responseEvent(old.owner, "response.created", "response-stale");
      consultBroadcast(old.context).mockClear();
      consult(old.owner, "item-stale", "call-stale", "private question");
      await nextEventLoopTurn();
      expect(old.bridge.submitToolResult).toHaveBeenCalledOnce();
      expect(consultBroadcast(old.context)).toHaveBeenCalledOnce();

      await activate(replacement.owner, replacement.closeProvider);
      submission.resolve(undefined);
      await nextEventLoopTurn();
      consult(old.owner, "item-closed", "call-closed", "private question");

      expect(consultBroadcast(old.context)).toHaveBeenCalledOnce();
      expect(consultBroadcast(replacement.context)).not.toHaveBeenCalled();
      expect(old.runToolAgentConsult).toHaveBeenCalledOnce();
    } finally {
      submission.resolve(undefined);
      await old.owner.close();
      await replacement.owner.close();
    }
  });

  it("still runs and submits direct consults when lifecycle observation throws", async () => {
    const context = controlContext(vi.fn(), (event) => {
      if (event.type.startsWith("tool.")) {
        throw new Error("observer unavailable");
      }
    });
    const { owner, bridge, closeProvider, runToolAgentConsult } = createControlFixture({
      voiceSessionId: "voice-consult-observer-failure",
      connId: "conn-consult-owner",
      context,
    });
    owner.control.bindBridge(bridge);
    await activate(owner, closeProvider);
    try {
      responseEvent(owner, "response.created", "response-observed");
      consultBroadcast(context).mockClear();
      consult(owner, "item-observed", "call-observed", "private question");
      await nextEventLoopTurn();
      expect(bridge.submitToolResult).toHaveBeenCalledWith("call-observed", { result: "done" });
      expect(runToolAgentConsult).toHaveBeenCalledOnce();
      expect(bridge.submitToolResult).toHaveBeenCalledOnce();
      expect(consultBroadcast(context)).toHaveBeenCalledTimes(2);
    } finally {
      await owner.close();
    }
  });

  it.each(["failed", "incomplete"] as const)(
    "keeps Gateway-controlled browser Talk reusable after a %s response",
    async (status) => {
      const warn = vi.fn();
      const talkEvents: Array<{ type: string; payload: unknown }> = [];
      const { owner, closeProvider, closeLogicalSession } = createControlFixture({
        voiceSessionId: `voice-${status}`,
        providerId: "openai",
        connId: "conn-gateway",
        context: controlContext(warn, (event) => talkEvents.push(event)),
      });
      await activate(owner, closeProvider);
      responseEvent(owner, "response.created", "response-1");
      const firstOutcome = {
        status,
        responseId: "response-1",
        message: `provider ${status}`,
      } as const;
      owner.control.onResponseDone?.(firstOutcome);
      responseEvent(owner, "response.done", "response-1");
      responseEvent(owner, "response.created", "response-2");
      owner.control.onResponseDone?.({ status: "completed", responseId: "response-2" });
      responseEvent(owner, "response.done", "response-2");

      expect(talkEvents.filter((event) => event.type === "session.error")).toHaveLength(1);
      expect(talkEvents.filter((event) => event.type === "turn.ended")).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(`talk Gateway control provider ${status}`);
      expect(closeProvider).not.toHaveBeenCalled();
      expect(closeLogicalSession).not.toHaveBeenCalled();

      await owner.close();
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "persists sideband transcripts, settles a %s consult, and closes idempotently",
    async (outcome) => {
      const consultResult = createDeferred<{ text: string }>();
      const cancelled = {
        ok: true,
        mode: "cancel" as const,
        sessionKey: sessionTarget.canonicalKey,
        active: true,
        aborted: true,
        message: "Cancelled the active OpenClaw run.",
        speak: true,
        show: true,
        suppress: false,
      };
      const controlAgentRun = vi
        .fn(async () => ({
          ...cancelled,
          ok: false,
          active: false,
          aborted: false,
          message: "There is no active OpenClaw run to cancel.",
        }))
        .mockResolvedValueOnce(cancelled);
      const runAgentConsult = vi.fn(async (_args: unknown, signal: AbortSignal) => {
        const result = await consultResult.promise;
        if (outcome === "cancelled") {
          expect(signal.aborted).toBe(true);
          throw new DOMException("Host cancelled the consult", "AbortError");
        }
        return result;
      });
      const { owner, bridge, closeProvider, appendTranscript, closeLogicalSession } =
        createControlFixture({
          voiceSessionId: "voice-gateway",
          supportsToolCalls: true,
          connId: "conn-gateway",
          runToolAgentConsult: runAgentConsult,
          runAgentConsult,
          controlAgentRun,
        });
      owner.control.bindBridge(bridge);
      await activate(owner, closeProvider);

      owner.control.onTranscript?.("user", "check the repository", true);
      consult(owner, "item-consult", "call-consult", "check the repository");
      await vi.waitFor(() => expect(runAgentConsult).toHaveBeenCalledOnce());
      const cancelToolCall = (callId: string) =>
        owner.control.onToolCall?.({
          itemId: callId,
          callId,
          name: "openclaw_agent_control",
          args: { text: "cancel", mode: "cancel" },
        });
      if (outcome === "cancelled") {
        cancelToolCall("call-cancel");
        await vi.waitFor(() =>
          expect(bridge.submitToolResult).toHaveBeenCalledWith("call-cancel", cancelled),
        );
      }
      consultResult.resolve({ text: "The repository is clean." });
      const expectedResult =
        outcome === "cancelled"
          ? expect.objectContaining({ status: "cancelled" })
          : { result: "The repository is clean." };
      await vi.waitFor(() =>
        expect(bridge.submitToolResult).toHaveBeenCalledWith("call-consult", expectedResult),
      );
      expect(appendTranscript).toHaveBeenCalledWith({
        entryId: expect.stringMatching(/^gateway-[0-9a-f-]+-1$/),
        role: "user",
        text: "check the repository",
      });
      if (outcome === "cancelled") {
        await nextEventLoopTurn();
        owner.control.onTranscript?.("user", "cancel", true);
        cancelToolCall("call-next-cancel");
        await vi.waitFor(() =>
          expect(bridge.submitToolResult).toHaveBeenCalledWith(
            "call-next-cancel",
            expect.objectContaining({ active: false }),
          ),
        );
        expect(controlAgentRun).toHaveBeenCalledTimes(2);
        expect(bridge.sendUserMessage).not.toHaveBeenCalled();
      }

      const closeParams = {
        voiceSessionId: "voice-gateway",
        sessionKey: sessionTarget.sessionKey,
        connId: "conn-gateway",
      };
      await expect(
        closeTalkClientGatewayControlSession({ ...closeParams, connId: "conn-other" }),
      ).rejects.toThrow("not owned by this client");
      await expect(closeTalkClientGatewayControlSession(closeParams)).resolves.toBe(true);
      await expect(closeTalkClientGatewayControlSession(closeParams)).resolves.toBe(false);
      expect(closeProvider).toHaveBeenCalledOnce();
      expect(closeLogicalSession).toHaveBeenCalledOnce();
    },
  );

  it.each(["tool", "delegation"] as const)(
    "handles spoken status, steering, and cancellation during a %s consult",
    async (entry) => {
      const controlAgentRun = vi.fn(async ({ text }: { text: string }) => ({
        ok: true,
        mode:
          text === "cancel"
            ? ("cancel" as const)
            : text === "status"
              ? ("status" as const)
              : ("steer" as const),
        sessionKey: sessionTarget.canonicalKey,
        active: true,
        ...(text === "cancel" ? { aborted: true } : { queued: text !== "status" }),
        message: `${text} accepted`,
        speak: true,
        show: true,
        suppress: false,
      }));
      const runStarted = createDeferred();
      const runAgentConsult = vi.fn(
        async (_args: unknown, signal: AbortSignal) =>
          await new Promise<{ text: string }>((_resolve, reject) => {
            runStarted.resolve();
            signal.addEventListener(
              "abort",
              () =>
                reject(
                  signal.reason instanceof Error
                    ? signal.reason
                    : new Error("Realtime voice consult aborted"),
                ),
              { once: true },
            );
          }),
      );
      const { owner, bridge } = createControlFixture({
        voiceSessionId: `voice-spoken-control-${entry}`,
        connId: `conn-spoken-control-${entry}`,
        runToolAgentConsult: runAgentConsult,
        runAgentConsult,
        controlAgentRun,
      });
      if (entry === "delegation") {
        owner.control.bindControl?.({ sendUserMessage: bridge.sendUserMessage });
      } else {
        owner.control.bindBridge(bridge);
      }
      await activate(owner);
      const delegationController = new AbortController();
      const delegation =
        entry === "delegation"
          ? owner
              .runAgentConsult({ prompt: "long task", signal: delegationController.signal })
              .catch((error: unknown) => error)
          : undefined;
      if (entry === "tool") {
        consult(owner, "item-long", "call-long", "long task");
      }
      try {
        await runStarted.promise;
        for (const text of ["status", "use the release branch instead", "cancel"]) {
          owner.control.onTranscript?.("user", text, true);
          await vi.waitFor(() =>
            expect(controlAgentRun).toHaveBeenCalledTimes(
              text === "status" ? 1 : text === "cancel" ? 3 : 2,
            ),
          );
        }
        expect(controlAgentRun.mock.calls.map(([input]) => input.text)).toEqual([
          "status",
          "use the release branch instead",
          "cancel",
        ]);
        expect(bridge.sendUserMessage).toHaveBeenCalledTimes(3);
        if (delegation) {
          await expect(delegation).resolves.toBeInstanceOf(Error);
          expect(bridge.submitToolResult).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() =>
            expect(bridge.submitToolResult).toHaveBeenCalledWith(
              "call-long",
              expect.objectContaining({ status: "cancelled" }),
            ),
          );
        }
      } finally {
        delegationController.abort(new Error("test cleanup"));
        await owner.close();
        await delegation;
      }
    },
  );

  it.each([
    { entry: "tool", transition: "close" },
    { entry: "tool", transition: "replace" },
    { entry: "delegation", transition: "close" },
    { entry: "delegation", transition: "replace" },
  ] as const)(
    "fences $entry admission when $transition occurs during transcript flush",
    async ({ entry, transition }) => {
      const flush = createDeferred();
      const flushTranscript = vi.fn(() => flush.promise);
      const registration = createDeferred<boolean>();
      const backend = vi.fn(async () => ({ text: "must not run" }));
      const backendSteer = vi.fn(async () => ({ text: "" }));
      let ownerInstalled = false;
      const runAgentConsult = Object.assign(
        vi.fn<ConsultRunner>(async (_args, _signal, ready) => {
          ownerInstalled = true;
          try {
            await ready?.();
            registration.resolve(true);
            return await backend();
          } catch (error) {
            registration.resolve(false);
            throw error;
          }
        }),
        {
          steer: vi.fn(async () => {
            if (!ownerInstalled || !(await registration.promise)) {
              throw new Error("The active Talk consult is no longer current");
            }
            return await backendSteer();
          }),
        },
      );
      const common = controlOptions({
        voiceSessionId: `voice-flush-${entry}-${transition}`,
        connId: `conn-flush-${entry}-${transition}`,
        runToolAgentConsult: backend,
        runAgentConsult,
      });
      const owner = createTalkClientGatewayControlOwner({ ...common, flushTranscript });
      let replacement: ReturnType<typeof createTalkClientGatewayControlOwner> | undefined;
      let delegation: Promise<unknown> | undefined;
      let steering: Promise<unknown> | undefined;
      await activate(owner);
      try {
        if (entry === "delegation") {
          delegation = owner
            .runAgentConsult({ prompt: "queued task" })
            .catch((error: unknown) => error);
        } else {
          consult(owner, "item-flush", "call-flush", "queued task");
        }
        await vi.waitFor(() => expect(flushTranscript).toHaveBeenCalledOnce());
        if (entry === "delegation") {
          steering = owner.runAgentConsult
            .steer?.({ prompt: "latest task" })
            .catch((error: unknown) => error);
          if (!steering) {
            throw new Error("owned Talk runner did not expose steering");
          }
        }
        if (transition === "replace") {
          replacement = createTalkClientGatewayControlOwner({
            ...common,
            flushTranscript: vi.fn(async () => undefined),
          });
          await activate(replacement);
        } else {
          void owner.close();
        }
        if (delegation) {
          await expect(delegation).resolves.toBeInstanceOf(Error);
          await expect(steering).resolves.toBeInstanceOf(Error);
        }
        expect(backend).not.toHaveBeenCalled();
        expect(backendSteer).not.toHaveBeenCalled();
        flush.resolve();
        await owner.close();
      } finally {
        flush.resolve();
        registration.resolve(false);
        await owner.close();
        await replacement?.close();
        await delegation;
        await steering;
      }
    },
  );

  it.each(["owned", "reusable"] as const)(
    "fences %s delegated admission when replacement lands after readiness settles",
    async (mode) => {
      const backend = vi.fn(async () => ({ text: "must not run" }));
      let replaceOwner = async () => {};
      const runToolAgentConsult = vi.fn<
        Parameters<typeof createTalkClientGatewayControlOwner>[0]["runToolAgentConsult"]
      >(async (_args, _signal, assertCurrent) => {
        await Promise.resolve();
        await replaceOwner();
        assertCurrent?.();
        return await backend();
      });
      const runAgentConsult = Object.assign(
        vi.fn<ConsultRunner>(async (_args, _signal, ready, assertCurrent) => {
          await ready?.();
          await replaceOwner();
          assertCurrent?.();
          return await backend();
        }),
        {
          claimAppend: vi.fn(() => true),
          claimFailureAppend: vi.fn(() => true),
        },
      );
      const common = controlOptions({
        voiceSessionId: `voice-post-readiness-replacement-${mode}`,
        connId: `conn-post-readiness-replacement-${mode}`,
        runToolAgentConsult,
        runAgentConsult,
      });
      const owner = createTalkClientGatewayControlOwner(common);
      let replacement: ReturnType<typeof createTalkClientGatewayControlOwner> | undefined;
      replaceOwner = async () => {
        replacement = createTalkClientGatewayControlOwner(common);
        await activate(replacement);
      };
      await activate(owner);
      if (mode === "owned") {
        owner.runAgentConsult.adoptCompletionClaims?.();
      }

      try {
        await expect(owner.runAgentConsult({ prompt: "queued task" })).rejects.toThrow(
          /closed|not active/,
        );
        expect(backend).not.toHaveBeenCalled();
      } finally {
        await owner.close();
        await replacement?.close();
      }
    },
  );

  it("revokes a replaced owner's retained final before deferred teardown", async () => {
    const claimAppend = vi.fn(() => true);
    const claimFailureAppend = vi.fn(() => true);
    const revokeRequesterFinal = vi.fn();
    const append = vi.fn(() => true);
    const requesterFinal: { append: (text: string) => boolean } = { append };
    let acceptedSignal: AbortSignal | undefined;
    let retainedRequesterFinal: typeof requesterFinal | undefined;
    const runAgentConsult = Object.assign(
      vi.fn<ConsultRunner>(async (_args, signal, ready, _assertCurrent, receivedRequesterFinal) => {
        await ready?.();
        acceptedSignal = signal;
        retainedRequesterFinal = receivedRequesterFinal;
        return { text: "delegated", yielded: true as const };
      }),
      {
        claimAppend,
        claimFailureAppend,
        revokeRequesterFinal,
      },
    );
    const common = controlOptions({
      voiceSessionId: "voice-replaced-final",
      connId: "conn-replaced-final",
      runAgentConsult,
    });
    const owner = createTalkClientGatewayControlOwner(common);
    const replacement = createTalkClientGatewayControlOwner(common);
    await activate(owner);
    owner.runAgentConsult.adoptCompletionClaims?.();
    await expect(owner.runAgentConsult({ prompt: "work", requesterFinal })).resolves.toEqual({
      text: "delegated",
      yielded: true,
    });
    await activate(replacement);

    try {
      expect(revokeRequesterFinal).toHaveBeenCalledOnce();
      expect(acceptedSignal?.aborted).toBe(false);
      expect(retainedRequesterFinal?.append("late final")).toBe(false);
      expect(append).not.toHaveBeenCalled();
      expect(owner.runAgentConsult.claimAppend?.()).toBe(false);
      expect(claimAppend).toHaveBeenCalledOnce();
      expect(owner.runAgentConsult.claimFailureAppend?.()).toBe(false);
      expect(claimFailureAppend).toHaveBeenCalledOnce();
    } finally {
      await owner.close();
      expect(revokeRequesterFinal).toHaveBeenCalledOnce();
      await replacement.close();
    }
    expect(acceptedSignal?.aborted).toBe(false);
  });

  it("keeps delegation steering pending until transcript admission publishes the backend", async () => {
    const flush = createDeferred();
    const finish = createDeferred<{ text: string }>();
    const registered = createDeferred();
    const flushTranscript = vi.fn(() => flush.promise);
    let ownerInstalled = false;
    let steeringOutcome: "pending" | "resolved" | "rejected" = "pending";
    const backendStarted = vi.fn();
    const steer = vi.fn(async () => {
      if (!ownerInstalled) {
        throw new Error("No active Talk consult is available to steer");
      }
      await registered.promise;
      return { text: "" };
    });
    const runAgentConsult = Object.assign(
      vi.fn<ConsultRunner>(async (_args, _signal, ready) => {
        ownerInstalled = true;
        await ready?.();
        backendStarted();
        registered.resolve();
        return await finish.promise;
      }),
      { steer },
    );
    const owner = createOwner({
      voiceSessionId: "voice-flush-steering",
      connId: "conn-flush-steering",
      runToolAgentConsult: vi.fn(async () => ({ text: "unused" })),
      runAgentConsult,
      flushTranscript,
    });
    await activate(owner);
    owner.runAgentConsult.adoptCompletionClaims?.();

    const first = owner.runAgentConsult({ prompt: "first task" });
    await vi.waitFor(() => expect(flushTranscript).toHaveBeenCalledOnce());
    const steering = owner.runAgentConsult.steer?.({ prompt: "latest task" }).then(
      () => {
        steeringOutcome = "resolved";
      },
      () => {
        steeringOutcome = "rejected";
      },
    );
    if (!steering) {
      throw new Error("owned Talk runner did not expose steering");
    }

    try {
      await Promise.resolve();
      expect(steeringOutcome).toBe("pending");
      expect(backendStarted).not.toHaveBeenCalled();
      flush.resolve();
      await steering;
      expect(steeringOutcome).toBe("resolved");
      expect(steer).toHaveBeenCalledOnce();
      expect(backendStarted).toHaveBeenCalledOnce();
      finish.resolve({ text: "done" });
      await expect(first).resolves.toEqual({ text: "done" });
    } finally {
      flush.resolve();
      registered.resolve();
      finish.resolve({ text: "cleanup" });
      await steering;
      await first.catch(() => undefined);
      await owner.close();
    }
  });

  it.each(["tool", "delegation"] as const)(
    "never admits a %s consult after flush completion schedules closure",
    async (entry) => {
      const flush = createDeferred();
      const transitioned = createDeferred();
      const admissionsAfterClose: boolean[] = [];
      let closed = false;
      const flushTranscript = vi.fn(() => flush.promise);
      const backend = vi.fn(async () => {
        admissionsAfterClose.push(closed);
        return { text: "accepted while open" };
      });
      const runAgentConsult = vi.fn(
        async (_args: unknown, _signal: AbortSignal, ready?: () => Promise<void>) => {
          await ready?.();
          return await backend();
        },
      );
      const owner = createOwner({
        voiceSessionId: `voice-flush-completion-${entry}`,
        connId: `conn-flush-completion-${entry}`,
        runToolAgentConsult: backend,
        runAgentConsult,
        flushTranscript,
      });
      void flush.promise.then(() => {
        queueMicrotask(() => {
          closed = true;
          void owner.close();
          transitioned.resolve();
        });
      });
      await activate(owner);
      let delegation: Promise<unknown> | undefined;
      try {
        if (entry === "delegation") {
          delegation = owner.runAgentConsult({ prompt: "queued task" }).catch(() => undefined);
        } else {
          consult(owner, "item-flush-completion", "call-flush-completion", "queued task");
        }
        await vi.waitFor(() => expect(flushTranscript).toHaveBeenCalledOnce());
        flush.resolve();
        await transitioned.promise;
        await owner.close();
        await delegation;
        expect(admissionsAfterClose).not.toContain(true);
      } finally {
        flush.resolve();
        await owner.close();
        await delegation;
      }
    },
  );
});

const statusResult = {
  ok: true,
  mode: "status" as const,
  sessionKey: sessionTarget.canonicalKey,
  active: false,
  message: "No active request.",
  speak: true,
  show: true,
  suppress: false,
};

describe("native Talk control admission", () => {
  it("answers an execution failure once without disclosing private details", async () => {
    const execute = vi.fn(async () => {
      throw new Error("private execution failure");
    });
    const respond = vi.fn();
    const owner = createTalkRealtimeRunControlOwner({
      controlSource: "delegation",
      hasActiveRun: () => false,
      prepare: () => execute,
      speak: vi.fn(),
      warn: vi.fn(),
    });
    expect(owner.handleDelegationInput?.("status", respond)).toBe("control");
    await owner.close();
    expect(respond).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Please try again."));
    expect(respond.mock.calls[0]?.[0]).not.toContain("private");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("does not acquire readiness for task fallthrough or saturated controls and does not retry a throwing result sink", async () => {
    const release = createDeferred();
    const ready = vi.fn(() => release.promise);
    const execute = vi.fn(async () => statusResult);
    const warn = vi.fn();
    const owner = createTalkRealtimeRunControlOwner({
      controlSource: "delegation",
      hasActiveRun: () => false,
      prepare: () => execute,
      speak: vi.fn(),
      warn,
    });
    const overflowReply = vi.fn();
    const throwingReply = vi.fn(() => {
      throw new Error("send failed");
    });
    try {
      expect(owner.handleDelegationInput?.("Check the weather.", vi.fn(), ready)).toBe("consult");
      expect(ready).not.toHaveBeenCalled();
      for (let index = 0; index < 9; index += 1) {
        owner.handleDelegationInput?.("status", index === 0 ? throwingReply : vi.fn(), ready);
      }
      owner.handleDelegationInput?.("cancel", overflowReply, ready);
      expect(ready).toHaveBeenCalledOnce();
      expect(overflowReply).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("queue is full"),
      );
      release.resolve();
      await owner.close();
      expect(ready).toHaveBeenCalledTimes(9);
      expect(execute).toHaveBeenCalledTimes(9);
      expect(throwingReply).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("send failed"));
    } finally {
      release.resolve();
      await owner.close();
    }
  });

  it.each(["replace", "disconnect"] as const)(
    "fences retained native input and awaited replies after %s",
    async (ending) => {
      const result = createDeferred<typeof statusResult>();
      const controlAgentRun = vi.fn(async () => await result.promise);
      let connected = true;
      const common = controlOptions({
        voiceSessionId: `native-fence-${ending}`,
        connId: `native-fence-${ending}`,
        controlSource: "delegation" as const,
        assertConnectionOpen: () => {
          if (!connected) {
            throw new Error("disconnected");
          }
        },
        runToolAgentConsult: vi.fn(async () => ({ text: "unexpected task" })),
        runAgentConsult: vi.fn(async () => ({ text: "unexpected task" })),
        controlAgentRun,
      });
      const owner = createTalkClientGatewayControlOwner(common);
      const bridge = controlBridge();
      owner.control.bindBridge(bridge);
      await activate(owner);
      let replacement: ReturnType<typeof createTalkClientGatewayControlOwner> | undefined;
      const respond = vi.fn();
      const handleInput = owner.control.handleDelegationInput!;
      try {
        owner.control.onTranscript?.("user", "status", true);
        expect(common.appendTranscript).toHaveBeenCalledOnce();
        expect(controlAgentRun).not.toHaveBeenCalled();
        expect(handleInput("status", respond)).toBe("control");
        await vi.waitFor(() => expect(controlAgentRun).toHaveBeenCalledOnce());
        if (ending === "replace") {
          replacement = createTalkClientGatewayControlOwner(common);
          await activate(replacement);
        } else if (ending === "disconnect") {
          connected = false;
        }
        expect(() => handleInput("Check the weather.", respond)).toThrow(/closed|disconnected/);
        result.resolve(statusResult);
        await owner.close();
        expect(controlAgentRun).toHaveBeenCalledOnce();
        expect(respond).not.toHaveBeenCalled();
        expect(bridge.sendUserMessage).not.toHaveBeenCalled();
        expect(common.runAgentConsult).not.toHaveBeenCalled();
      } finally {
        result.resolve(statusResult);
        await owner.close();
        await replacement?.close();
      }
    },
  );
});

describe("Talk client reusable Gateway consults", () => {
  it.each([
    { ending: "provider-close", preserveRuns: undefined },
    { ending: "explicit-close", preserveRuns: false },
  ] as const)(
    "retires replacing function-tool transport after $ending (preserveRuns=$preserveRuns)",
    async ({ ending, preserveRuns }) => {
      const finish = createDeferred<{ text: string }>();
      const runToolAgentConsult = vi.fn(
        async (_args: unknown, _signal: AbortSignal) => finish.promise,
      );
      const revokeRequesterFinal = vi.fn();
      const runAgentConsult = Object.assign(
        vi.fn(async () => ({ text: "unused" })),
        {
          claimAppend: vi.fn(() => true),
          revokeRequesterFinal,
        },
      );
      const voiceSessionId = `voice-function-tool-${ending}-${preserveRuns}`;
      const connId = `conn-${voiceSessionId}`;
      const closeProvider = vi.fn(async () => undefined);
      const owner = createOwner({
        voiceSessionId,
        connId,
        supportsToolCalls: true,
        runToolAgentConsult,
        runAgentConsult,
      });
      const bridge = controlBridge();
      owner.control.bindBridge(bridge);
      await activate(owner, closeProvider);
      const unregister = registerTalkVoiceSession({
        voiceSessionId,
        connId,
        sessionTarget,
        selection: {
          provider: "openai",
          voice: "marin",
          voices: ["marin", "cedar"],
          canChange: true,
        },
        launch: { provider: "openai", model: "gpt-realtime-2.1" },
        providerReady: true,
      });
      let changing: ReturnType<typeof requestTalkVoiceChange> | undefined;
      let authorityCurrent = true;
      try {
        consult(
          owner,
          "item-voice-change",
          "call-voice-change",
          "Change your voice and keep working",
        );
        await vi.waitFor(() => expect(runToolAgentConsult).toHaveBeenCalledOnce());
        const runSignal = runToolAgentConsult.mock.calls[0]?.[1];
        expect(runSignal?.aborted).toBe(false);
        changing = requestTalkVoiceChange({
          session: resolveTalkVoiceSession({ kind: "client", connId, voiceSessionId }),
          voice: "cedar",
          requesterConnId: connId,
          assertCurrent: () => {
            if (!authorityCurrent) {
              throw new Error("Voice requester retired");
            }
          },
          send: vi.fn(),
        });
        void changing.catch(() => {});
        if (ending === "provider-close") {
          owner.control.onClose?.("completed");
        } else {
          void owner.close({ preserveRuns });
        }
        authorityCurrent = false;
        expect(() => owner.assertOpen()).toThrow("closed");
        expect(() => owner.control.bindBridge(bridge)).toThrow("closed");
        expect(revokeRequesterFinal).toHaveBeenCalledOnce();
        expect(owner.runAgentConsult.claimAppend?.()).toBe(false);
        await nextEventLoopTurn();
        expect(runSignal?.aborted).toBe(preserveRuns === false);
        finish.resolve({ text: "Accepted work finished" });
        await owner.close();
        expect(bridge.submitToolResult).not.toHaveBeenCalled();
        expect(closeProvider).toHaveBeenCalledTimes(ending === "provider-close" ? 0 : 1);
      } finally {
        finish.resolve({ text: "Test cleanup" });
        await owner.close();
        unregister();
        cleanupTalkConnection(connId, { warn: vi.fn() });
        await changing?.catch(() => {});
      }
    },
  );
});
