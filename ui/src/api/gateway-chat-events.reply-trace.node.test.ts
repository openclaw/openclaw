/** @vitest-environment node */
import { afterEach, expect, it } from "vitest";
import { GatewayChatEvents } from "./gateway-chat-events.ts";
import { type ChatReplyStage, setGatewayRequestTracer } from "./gateway-request-trace.ts";

afterEach(() => setGatewayRequestTracer(undefined));

function traceStages() {
  const stages: Array<[string, ChatReplyStage]> = [];
  setGatewayRequestTracer({
    request: () => undefined,
    captureChatSend: () => undefined,
    chatReply: (runId, stage) => stages.push([runId, stage]),
  });
  return stages;
}

const client = (result: unknown) => ({
  request: async <T>() => {
    if (result instanceof Error) {
      throw result;
    }
    return result as T;
  },
});

const send = (events: GatewayChatEvents, runId: string, result: unknown) =>
  events.request(client(result), "chat.send", { sessionKey: "main", idempotencyKey: runId });

it("reports a send's admission, its first projected delta and terminal acks to the reply tracer", async () => {
  const stages = traceStages();
  const events = new GatewayChatEvents(() => {});

  await send(events, "run-1", { runId: "run-1", status: "started" });
  for (const state of ["delta", "final"]) {
    events.dispatch({
      type: "event",
      event: "chat",
      payload: { runId: "run-1", sessionKey: "main", state, message: { role: "assistant" } },
    });
  }
  await send(events, "run-2", { runId: "run-2", status: "ok" });
  await send(events, "run-9", { runId: "run-9", status: "completed" });
  await send(events, "run-3", { runId: "run-3", status: "timeout", summary: "aborted" });
  await send(events, "run-5", { runId: "run-5", status: "timeout" });
  await expect(send(events, "run-4", new Error("refused"))).rejects.toThrow("refused");
  await send(events, "run-6", { ok: true, aborted: true, runIds: ["run-1"] });
  // The page left after the send went out; the Gateway's later refusal is still a failure.
  const leave = new AbortController();
  const leftDuringSend = {
    request: async <T>(): Promise<T> => {
      leave.abort();
      throw new Error("timed out");
    },
  };
  const retained = { signal: leave.signal, retainSentResultOnAbort: true };
  const run7 = { sessionKey: "main", idempotencyKey: "run-7" };
  await expect(events.request(leftDuringSend, "chat.send", run7, retained)).rejects.toThrow(
    "timed out",
  );
  const run8 = { sessionKey: "main", idempotencyKey: "run-8" };
  await expect(
    events.request(client(new Error("aborted")), "chat.send", run8, { signal: leave.signal }),
  ).rejects.toThrow("aborted");
  await events.request(client({}), "chat.history", { sessionKey: "main" });

  expect(stages).toEqual([
    ["run-1", "sent"],
    ["run-1", "accepted"],
    ["run-1", "delta"],
    ["run-1", "final"],
    ["run-2", "sent"],
    ["run-2", "final"],
    ["run-9", "sent"],
    ["run-9", "final"],
    ["run-3", "sent"],
    ["run-3", "aborted"],
    ["run-5", "sent"],
    ["run-5", "error"],
    ["run-4", "sent"],
    ["run-4", "error"],
    ["run-6", "sent"],
    ["run-6", "aborted"],
    ["run-7", "sent"],
    ["run-7", "error"],
  ]);
});
