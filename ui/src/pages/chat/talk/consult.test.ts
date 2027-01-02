/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REALTIME_VOICE_AGENT_CONSULT_EMPTY_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT,
} from "../../../../../src/talk/agent-consult-tool.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { consultRunResult } from "./consult.test-support.ts";
import { steerRealtimeTalkActiveConsult, submitRealtimeTalkConsult } from "./shared.ts";

const consultRun = consultRunResult();

function createChatEvents() {
  let listener: ((event: { event: string; payload?: unknown }) => void) | undefined;
  return {
    addEventListener: vi.fn((callback: typeof listener) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    }),
    reply(text: string) {
      this.final({ role: "assistant", provider: "openclaw", model: "delivery-mirror", text });
    },
    final(message?: unknown) {
      listener?.({ event: "chat", payload: { runId: "run-1", state: "final", message } });
    },
    error(errorMessage: string) {
      listener?.({ event: "chat", payload: { runId: "run-1", state: "error", errorMessage } });
    },
  };
}

function scheduleReply(events: ReturnType<typeof createChatEvents>, text: string) {
  window.setTimeout(() => {
    events.final();
    window.setTimeout(() => events.reply(text), 300);
  }, 0);
}

type ConsultParams = Parameters<typeof submitRealtimeTalkConsult>[0];
function consultContext(client: object, overrides: Partial<ConsultParams["ctx"]> = {}) {
  return { client, sessionKey: "agent:main:main", callbacks: {}, ...overrides } as never;
}
function consultFixture(
  onStart: (events: ReturnType<typeof createChatEvents>) => void,
  wait?: () => unknown,
  history?: () => unknown,
) {
  const events = createChatEvents();
  const submit = vi.fn();
  const request = vi.fn(async (method: string) => {
    if (method === "talk.client.toolCall") {
      onStart(events);
      return consultRun;
    }
    if (method === "agent.wait" && wait) {
      return wait();
    }
    if (method === "chat.history" && history) {
      return history();
    }
    throw new Error(`unexpected request: ${method}`);
  });
  return {
    request,
    submit,
    start: () =>
      submitRealtimeTalkConsult({
        ctx: consultContext({ request, addEventListener: events.addEventListener }),
        callId: "call-1",
        args: { question: "Check status" },
        submit,
      }),
  };
}

function steeringFixture(suppressed = false) {
  const request = vi.fn(async () => ({
    ok: true,
    mode: "steer",
    sessionKey: "agent:main:main",
    active: true,
    queued: true,
    message: "Got it. I steered the active run.",
    speak: !suppressed,
    show: true,
    suppress: suppressed,
  }));
  return {
    request,
    ctx: consultContext({ request, addEventListener: vi.fn() }),
  };
}

describe("RealtimeTalkSession consult handoff", () => {
  afterEach(() => vi.useRealTimers());
  it("submits realtime consults through the Gateway tool-call endpoint", async () => {
    const order: string[] = [];
    const events = createChatEvents();
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === "talk.client.toolCall") {
        order.push("tool-call");
        setImmediate(() => {
          events.final({ text: "Basement lights are off." });
        });
        return consultRun;
      }
      throw new Error(`unexpected request: ${method}`);
    });
    const submit = vi.fn();
    const flushTranscriptWrites = vi.fn(async () => {
      order.push("flush");
    });

    await submitRealtimeTalkConsult({
      ctx: {
        client: { request, addEventListener: events.addEventListener },
        sessionKey: "agent:main:main",
        voiceSessionId: "voice-1",
        flushTranscriptWrites,
        callbacks: {},
      } as never,
      callId: "call-1",
      args: { question: "Are the basement lights off?" },
      submit,
    });

    expect(request).toHaveBeenCalledWith("talk.client.toolCall", {
      sessionKey: "agent:main:main",
      voiceSessionId: "voice-1",
      name: "openclaw_agent_consult",
      callId: "call-1",
      args: { question: "Are the basement lights off?" },
    });
    expect(submit).toHaveBeenCalledWith("call-1", { result: "Basement lights are off." });
    expect(order).toEqual(["flush", "tool-call"]);
  });
  it("does not start a consult after aborting during the transcript flush", async () => {
    const flushPending = createDeferred();
    const flushTranscriptWrites = vi.fn(async () => await flushPending.promise);
    const request = vi.fn();
    const submit = vi.fn();
    const controller = new AbortController();

    const consult = submitRealtimeTalkConsult({
      ctx: consultContext({ request }, { voiceSessionId: "voice-1", flushTranscriptWrites }),
      callId: "call-1",
      args: { question: "Check status" },
      submit,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(flushTranscriptWrites).toHaveBeenCalledOnce());

    controller.abort();
    flushPending.resolve();
    await consult;

    expect(request).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledOnce();
  });

  it.each([
    { agentSessionKey: "agent:voice:home", abortFails: false },
    { agentSessionKey: "global", abortFails: false },
    { agentSessionKey: "agent:voice:home", abortFails: true },
  ])(
    "settles cancellation for $agentSessionKey even if the abort RPC fails: $abortFails",
    async ({ agentSessionKey, abortFails }) => {
      type Acknowledgement = { runId: string; agentId: string; agentSessionKey: string };
      const pendingAcknowledgement = createDeferred<Acknowledgement>();
      const request = vi.fn(
        async (method: string, _params: unknown, options?: { signal?: AbortSignal }) => {
          if (method === "talk.client.toolCall") {
            expect(options).toBeUndefined();
            return await pendingAcknowledgement.promise;
          }
          if (method === "chat.abort") {
            if (abortFails) {
              throw new Error("Gateway disconnected during abort");
            }
            return { ok: true, aborted: true };
          }
          throw new Error(`unexpected request: ${method}`);
        },
      );
      const submit = vi.fn();
      const controller = new AbortController();

      const consult = submitRealtimeTalkConsult({
        ctx: consultContext({ request }, { sessionKey: "main" }),
        callId: "call-1",
        args: { question: "Check status" },
        submit,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

      controller.abort();
      pendingAcknowledgement.resolve({ runId: "run-1", agentId: "voice", agentSessionKey });
      await consult;

      expect(request).toHaveBeenCalledWith("chat.abort", {
        sessionKey: agentSessionKey,
        agentId: "voice",
        runId: "run-1",
      });
      expect(submit).toHaveBeenCalledOnce();
    },
  );

  it("reports the accepted consult run so the chat can adopt it, even when the ack arrives after detach", async () => {
    const pendingAcknowledgement = createDeferred<ReturnType<typeof consultRunResult>>();
    const request = vi.fn(async (method: string) => {
      if (method === "talk.client.toolCall") {
        return await pendingAcknowledgement.promise;
      }
      throw new Error(`unexpected request: ${method}`);
    });
    const onConsultRun = vi.fn();
    const detachController = new AbortController();
    const consult = submitRealtimeTalkConsult({
      ctx: consultContext(
        { request },
        { sessionKey: "agent:main:main", callbacks: { onConsultRun } },
      ),
      callId: "call-1",
      args: { question: "Keep working" },
      submit: vi.fn(),
      detachSignal: detachController.signal,
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(onConsultRun).not.toHaveBeenCalled();

    detachController.abort();
    pendingAcknowledgement.resolve(consultRun);
    await consult;

    expect(onConsultRun).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      sessionKey: "agent:main:main",
    });
  });

  it("detaches a direct consult on transport teardown without calling chat.abort even on late ack", async () => {
    const pendingAcknowledgement = createDeferred<{
      runId: string;
      agentId: string;
      agentSessionKey: string;
    }>();
    const request = vi.fn(async (method: string) => {
      if (method === "talk.client.toolCall") {
        return await pendingAcknowledgement.promise;
      }
      throw new Error(`unexpected request: ${method}`);
    });
    const submit = vi.fn();
    const onStatus = vi.fn();
    const detachController = new AbortController();

    const consult = submitRealtimeTalkConsult({
      ctx: consultContext({ request }, { sessionKey: "main", callbacks: { onStatus } }),
      callId: "call-1",
      args: { question: "Keep working" },
      submit,
      detachSignal: detachController.signal,
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

    detachController.abort();
    pendingAcknowledgement.resolve({
      runId: "run-1",
      agentId: "voice",
      agentSessionKey: "agent:voice:home",
    });
    await consult;

    expect(request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    expect(submit).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalledWith("listening");
  });

  it.each([
    {
      when: "pending",
      text: "The slow source reply wins.",
      checkpoint: 251,
      remaining: 50,
      wait: () => new Promise(() => {}),
    },
    {
      when: "completed first",
      text: "The source reply beats the fallback.",
      checkpoint: 0,
      remaining: 300,
      wait: () => ({ runId: "run-1", status: "ok" }),
    },
  ])(
    "keeps delayed source text when the empty-final wait is $when",
    async ({ text, checkpoint, remaining, wait }) => {
      vi.useFakeTimers();
      const { submit, start } = consultFixture((events) => scheduleReply(events, text), wait);
      const consult = start();
      if (checkpoint) {
        await vi.advanceTimersByTimeAsync(checkpoint);
        expect(submit).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(remaining);
      await consult;
      expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", { result: text });
    },
  );

  it("keeps source-reply final text when the empty-final wait completes later", async () => {
    const waitResult = createDeferred<{ runId: string; status: "ok" }>();
    const { request, submit, start } = consultFixture(
      (events) => {
        setImmediate(() => {
          events.final();
          setImmediate(() => {
            events.reply("The source reply still wins.");
          });
        });
      },
      () => waitResult.promise,
    );

    await start();
    waitResult.resolve({ runId: "run-1", status: "ok" });
    await Promise.resolve();

    expect(request).toHaveBeenCalledWith("agent.wait", {
      runId: "run-1",
      timeoutMs: 120_000,
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("call-1", {
      result: "The source reply still wins.",
    });
  });

  it.each([
    { terminalReply: undefined, result: "OpenClaw finished with no text." },
    { terminalReply: { disposition: "silent" }, result: "OpenClaw finished with no text." },
    {
      terminalReply: { disposition: "visible", text: "The answer from the run." },
      result: "The answer from the run.",
    },
  ])("submits $result after an empty final (%#)", async ({ terminalReply, result }) => {
    vi.useFakeTimers();
    const { request, submit, start } = consultFixture(
      (events) => {
        window.setTimeout(() => events.final(), 0);
      },
      () => ({ runId: "run-1", status: "ok", terminalReply }),
    );

    const consult = start();

    await vi.advanceTimersByTimeAsync(499);
    expect(submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await consult;

    expect(request).toHaveBeenCalledWith("agent.wait", {
      runId: "run-1",
      timeoutMs: 120_000,
    });
    expect(submit).toHaveBeenCalledWith("call-1", { result });
  });

  it.each([
    {
      label: "handoff after empty final before agent.wait resolves",
      text: REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT,
      waitBeforeSecondFinal: false,
      duplicate: false,
    },
    {
      label: "handoff after empty final and agent.wait ok",
      text: REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT,
      waitBeforeSecondFinal: true,
      duplicate: true,
    },
    {
      label: "explicit yield acknowledgment after empty final",
      text: "Handed off to helper; answer will follow.",
      waitBeforeSecondFinal: true,
      duplicate: false,
    },
  ])(
    "submits $label once without falling back to empty text",
    async ({ text, waitBeforeSecondFinal, duplicate }) => {
      vi.useFakeTimers();
      const waitResult = createDeferred<{ runId: string; status: "ok" }>();
      const { submit, start } = consultFixture(
        (events) => {
          window.setTimeout(() => {
            events.final();
            if (waitBeforeSecondFinal) {
              waitResult.resolve({ runId: "run-1", status: "ok" });
            }
            window.setTimeout(() => {
              events.reply(text);
              if (duplicate) {
                events.reply(text);
              }
            }, 50);
          }, 0);
        },
        () => waitResult.promise,
      );

      const consult = start();
      await vi.advanceTimersByTimeAsync(50);
      await consult;
      waitResult.resolve({ runId: "run-1", status: "ok" });
      await vi.advanceTimersByTimeAsync(600);

      expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", { result: text });
      expect(submit).not.toHaveBeenCalledWith("call-1", {
        result: REALTIME_VOICE_AGENT_CONSULT_EMPTY_TEXT,
      });
    },
  );

  it("submits the missing-reply error when a genuinely empty consult fails", async () => {
    const { submit, start } = consultFixture((events) => {
      setImmediate(() => {
        events.error("No answer was returned. Ask again if you still need one.");
      });
    });

    await start();

    expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", {
      error: "No answer was returned. Ask again if you still need one.",
    });
  });

  describe("when agent.wait cuts a long reply", () => {
    const answer = `${"The network covers the garden. ".repeat(150)}The key is in the blue box.`;
    const cut = `${answer.slice(0, 4_095)}…`;
    const assistant = (id: string, text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      __openclaw: { id, runId: "run-1" },
    });
    const transcript = {
      sessionId: "session-1",
      hasMore: false,
      messages: [
        { role: "user", content: "Check", __openclaw: { idempotencyKey: "run-1:user" } },
        assistant("m1", "Let me look that up."),
        assistant("m2", answer),
      ],
    };
    const cutReply = {
      runId: "run-1",
      status: "ok",
      terminalReply: { disposition: "visible", text: cut },
    };

    it.each([
      { name: "the whole answer from the transcript", history: () => transcript, result: answer },
      {
        name: "the cut reply if the transcript cannot be read",
        history: () => Promise.reject(new Error("Gateway disconnected")),
        result: cut,
      },
      {
        name: "the cut reply if the transcript has another answer",
        history: () => ({
          ...transcript,
          messages: [transcript.messages[0], assistant("m2", "Something else.")],
        }),
        result: cut,
      },
      {
        name: "only the last message if an earlier one begins with the same words",
        history: () => ({
          ...transcript,
          messages: [
            transcript.messages[0],
            assistant("m1", `${answer} I will check again.`),
            assistant("m2", answer),
          ],
        }),
        result: answer,
      },
      {
        name: "the whole answer if an earlier message cannot be loaded",
        history: () => ({
          ...transcript,
          messages: [
            transcript.messages[0],
            {
              role: "assistant",
              content: [{ type: "text", text: "Let me look…" }],
              __openclaw: { id: "m1", runId: "run-1", truncated: true, reason: "oversized" },
            },
            assistant("m2", answer),
          ],
        }),
        result: answer,
      },
      {
        name: "only a short answer that itself ends with an ellipsis",
        reply: "The network…",
        history: () => ({
          ...transcript,
          messages: [
            transcript.messages[0],
            assistant("m1", "The network is being checked."),
            assistant("m2", "The network…"),
          ],
        }),
        result: "The network…",
      },
    ])("submits $name", async ({ history, reply = cut, result }) => {
      vi.useFakeTimers();
      const { request, submit, start } = consultFixture(
        (events) => {
          window.setTimeout(() => events.final(), 0);
        },
        () => ({ ...cutReply, terminalReply: { disposition: "visible", text: reply } }),
        history,
      );

      const consult = start();
      await vi.advanceTimersByTimeAsync(500);
      await consult;

      expect(request).toHaveBeenCalledWith(
        "chat.history",
        { sessionKey: "agent:main:main", agentId: "main", limit: 200 },
        { signal: expect.any(AbortSignal) },
      );
      expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", { result });
    });

    it("still prefers a late chat event while the transcript loads", async () => {
      vi.useFakeTimers();
      const { submit, start } = consultFixture(
        (events) => {
          window.setTimeout(() => events.final(), 0);
          window.setTimeout(() => events.reply("The late event."), 2_000);
        },
        () => cutReply,
        () => new Promise(() => {}),
      );

      const consult = start();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(submit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await consult;

      expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", { result: "The late event." });
    });

    it.each([
      { name: "the cut reply while the transcript loads", text: cut, completedAt: 119_000 },
      {
        name: "the whole answer that has just loaded",
        text: cut,
        completedAt: 119_700,
        history: () =>
          new Promise((resolve) => {
            window.setTimeout(() => resolve(transcript), 100);
          }),
        result: answer,
      },
      { name: "a short reply in its grace period", text: "The blue box.", completedAt: 119_800 },
    ])("submits $name at the deadline", async ({ text, completedAt, history, result = text }) => {
      vi.useFakeTimers();
      const { submit, start } = consultFixture(
        (events) => {
          window.setTimeout(() => events.final(), 0);
        },
        () =>
          new Promise((resolve) => {
            window.setTimeout(
              () => resolve({ ...cutReply, terminalReply: { disposition: "visible", text } }),
              completedAt,
            );
          }),
        history ?? (() => new Promise(() => {})),
      );

      const consult = start();
      await vi.advanceTimersByTimeAsync(119_999);
      expect(submit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await consult;

      expect(submit).toHaveBeenCalledExactlyOnceWith("call-1", { result });
    });
  });

  it.each([
    {
      waitResult: { runId: "run-1", status: "error", error: "provider authentication failed" },
      expected: "provider authentication failed",
    },
    {
      waitResult: {
        runId: "run-1",
        status: "timeout",
        stopReason: "rpc",
        error: "aborted by operator",
      },
      expected: "aborted by operator",
    },
  ])("submits $expected from terminal empty-final waits", async ({ waitResult, expected }) => {
    const { submit, start } = consultFixture(
      (events) => {
        setImmediate(() => {
          events.final();
        });
      },
      () => waitResult,
    );

    await start();

    expect(submit).toHaveBeenCalledWith("call-1", { error: expected });
  });

  it("routes active consult steering through Gateway control endpoints", async () => {
    const { request, ctx } = steeringFixture(false);

    await steerRealtimeTalkActiveConsult({
      ctx,
      text: "use the safer path",
    });

    expect(request).toHaveBeenCalledWith("talk.client.steer", {
      sessionKey: "agent:main:main",
      text: "use the safer path",
    });
  });

  it("can suppress cancel control speech while the original consult submits the cancel result", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      mode: "cancel",
      sessionKey: "agent:main:main",
      active: true,
      aborted: true,
      message: "Cancelled the active OpenClaw run.",
      speak: true,
      show: true,
      suppress: false,
    }));
    const speakControlResult = vi.fn();

    await steerRealtimeTalkActiveConsult({
      ctx: {
        client: { request, addEventListener: vi.fn() },
        sessionKey: "agent:main:main",
        callbacks: {},
      } as never,
      text: "cancel that",
      speakControlResult,
    });

    expect(request).toHaveBeenCalledWith("talk.client.steer", {
      sessionKey: "agent:main:main",
      text: "cancel that",
    });
    expect(speakControlResult).not.toHaveBeenCalled();
  });

  it("speaks legacy suppressed steer acknowledgements instead of leaving voice silent", async () => {
    const { ctx } = steeringFixture(true);

    const speakControlResult = vi.fn();

    await steerRealtimeTalkActiveConsult({
      ctx,
      text: "use the safer path",
      speakControlResult,
    });

    expect(speakControlResult).toHaveBeenCalledWith(
      expect.stringContaining('Status: "Got it. I steered the active run."'),
    );
  });
});
