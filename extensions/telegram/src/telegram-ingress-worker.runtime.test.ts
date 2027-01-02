import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as telegramTransport from "./fetch-transport.js";
import type {
  TelegramIngressWorkerCommand,
  TelegramIngressWorkerMessage,
} from "./telegram-ingress-worker.js";
import { runTelegramIngressWorkerRuntime } from "./telegram-ingress-worker.runtime.js";

type RuntimePort = Parameters<typeof runTelegramIngressWorkerRuntime>[0]["port"];

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

const emptyPoll = () => jsonResponse(200, { ok: true, result: [] });
const errorPoll = (error_code: number, description: string, parameters?: unknown) =>
  jsonResponse(error_code, { ok: false, error_code, description, parameters });
const expectMessage = (messages: TelegramIngressWorkerMessage[], fields: object) =>
  expect(messages).toContainEqual(expect.objectContaining(fields));

function createRuntime(
  responses: Array<Response | Error>,
  options: {
    stopAfterPollSuccesses?: number;
    timeoutSeconds?: number;
    timeouts?: Record<string, number>;
    acknowledge?: () => Promise<number>;
    rejectAdmission?: string;
    initialUpdateId?: number;
  } = {},
) {
  const calls: number[] = [];
  const pollBodies: Array<Record<string, unknown>> = [];
  const messages: TelegramIngressWorkerMessage[] = [];
  const listeners = new Set<(message: TelegramIngressWorkerCommand) => void>();
  let pollSuccesses = 0;
  let rejected = false;
  const sendCommand = (message: TelegramIngressWorkerCommand) => {
    for (const listener of listeners) {
      listener(message);
    }
  };
  const port: RuntimePort = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "updates") {
        const acknowledge = (updateId: number) =>
          sendCommand({
            type: "spool-ack",
            requestId: message.requestId,
            result: { ok: true, updateId },
          });
        if (options.rejectAdmission && !rejected) {
          rejected = true;
          sendCommand({
            type: "spool-ack",
            requestId: message.requestId,
            result: { ok: false, message: options.rejectAdmission },
          });
        } else if (options.acknowledge) {
          void options.acknowledge().then(acknowledge);
        } else {
          acknowledge(42);
        }
      }
      if (message.type === "poll-success") {
        pollSuccesses += 1;
        if (pollSuccesses >= (options.stopAfterPollSuccesses ?? 1)) {
          sendCommand({ type: "stop" });
        }
      }
    },
    onMessage(listener) {
      listeners.add(listener);
    },
    close() {},
  };
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls.push(Date.now());
    pollBodies.push(
      JSON.parse((init?.body as string | undefined) ?? "{}") as Record<string, unknown>,
    );
    const responseIndex = Math.min(calls.length - 1, responses.length - 1);
    const response = expectDefined(responses[responseIndex], `Telegram response ${responseIndex}`);
    if (response instanceof Error) {
      throw response;
    }
    return response;
  };
  vi.spyOn(telegramTransport, "createTelegramTransport").mockReturnValue({
    fetch: fetchImpl,
    sourceFetch: fetchImpl,
    close: async () => {},
  });
  const done = runTelegramIngressWorkerRuntime({
    options: {
      token: "test-auth-token",
      accountId: "acct",
      initialUpdateId: options.initialUpdateId ?? null,
      apiRoot: "https://api.telegram.test",
      timeoutSeconds: options.timeoutSeconds,
      timeoutConfig: { timeouts: options.timeouts },
    },
    port,
  });
  return {
    calls,
    pollBodies,
    messages,
    done,
    elapsed: () => calls.map((calledAt) => calledAt - expectDefined(calls[0], "first poll")),
  };
}

async function flushRuntime(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-01T12:00:00.000Z"));
});

it("keeps short polling until a getUpdates request succeeds", async () => {
  const runtime = createRuntime([errorPoll(502, "Bad Gateway"), emptyPoll(), emptyPoll()], {
    stopAfterPollSuccesses: 2,
    timeoutSeconds: 30,
  });

  await flushRuntime();
  expectMessage(runtime.messages, { type: "poll-error", errorCode: 502 });
  await vi.advanceTimersByTimeAsync(1_000);
  await flushRuntime();
  await runtime.done;

  expect(runtime.pollBodies.map((body) => body.timeout)).toEqual([0, 0, 30]);
  for (const body of runtime.pollBodies) {
    expect(body.allowed_updates).toEqual(
      expect.arrayContaining(["message_reaction", "channel_post"]),
    );
    expect(body.allowed_updates).not.toContain("stopped_message_generation");
  }
});

it.each([
  { request: 80_000, poll: 62_000, explicit: undefined, expected: 62 },
  { request: 12_000, poll: 30_000, explicit: undefined, expected: 7 },
  { request: 2_000, poll: 30_000, explicit: undefined, expected: 0 },
  { request: 45_000, poll: 32_000, explicit: 2, expected: 2 },
])(
  "uses the $expected-second confirmed poll within a $request-ms request",
  async ({ request, poll, explicit, expected }) => {
    const runtime = createRuntime([emptyPoll(), emptyPoll()], {
      stopAfterPollSuccesses: 2,
      timeoutSeconds: explicit,
      timeouts: {
        "plugin.telegram.long-poll": poll,
        "plugin.telegram.get-updates-request": request,
      },
    });
    await runtime.done;
    expect(runtime.pollBodies.map((body) => body.timeout)).toEqual([0, expected]);
  },
);

function fetchFailure(code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

it("retries a bad TLS record at the same getUpdates offset", async function retryBadRecordMac() {
  const runtime = createRuntime(
    [
      emptyPoll(),
      fetchFailure("ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC"),
      jsonResponse(200, { ok: true, result: [{ update_id: 42 }] }),
      emptyPoll(),
    ],
    { initialUpdateId: 41, stopAfterPollSuccesses: 3, timeoutSeconds: 30 },
  );

  await Promise.all([runtime.done, vi.advanceTimersByTimeAsync(1_000)]);

  expect(runtime.elapsed()).toEqual([0, 0, 1_000, 1_000]);
  expect(runtime.pollBodies).toMatchObject([
    { offset: 42, timeout: 0 },
    { offset: 42, timeout: 30 },
    { offset: 42, timeout: 30 },
    { offset: 43, timeout: 30 },
  ]);
  expectMessage(runtime.messages, { type: "spooled", updateId: 42 });
});

it("propagates TLS certificate failures", async function rejectInvalidCertificate() {
  const failure = fetchFailure("ERR_TLS_CERT_ALTNAME_INVALID");
  const runtime = createRuntime([failure]);

  await expect(runtime.done).rejects.toBe(failure);
});

it("backs off idle polls without hot spinning and resets immediately when activity resumes", async () => {
  const runtime = createRuntime(
    [
      ...Array.from({ length: 9 }, emptyPoll),
      jsonResponse(200, { ok: true, result: [{ update_id: 42 }] }),
      emptyPoll(),
    ],
    { stopAfterPollSuccesses: 11 },
  );

  await flushRuntime();
  await vi.advanceTimersByTimeAsync(4_550);
  await runtime.done;

  expect(runtime.elapsed()).toEqual([0, 0, 50, 150, 350, 750, 1_550, 2_550, 3_550, 4_550, 4_550]);
  expectMessage(runtime.messages, { type: "spooled", updateId: 42 });
});

it("advances getUpdates offset only after the whole response is acknowledged", async () => {
  const spoolGate = Promise.withResolvers<number>();
  const updates = [
    { update_id: 42, message: { text: "hi" } },
    { update_id: 44, message: { text: "again" } },
    { update_id: 42, message: { text: "hi" } },
  ];
  const { messages, pollBodies, calls, done } = createRuntime(
    [jsonResponse(200, { ok: true, result: updates }), emptyPoll()],
    { stopAfterPollSuccesses: 2, timeoutSeconds: 1, acknowledge: () => spoolGate.promise },
  );

  await flushRuntime();
  expect(messages.filter((message) => message.type === "updates")).toEqual([
    expect.objectContaining({ updates, queued: 3 }),
  ]);
  expect(messages.some((m) => m.type === "spooled")).toBe(false);
  expect(calls).toHaveLength(1);

  spoolGate.resolve(44);
  await flushRuntime();
  await vi.advanceTimersByTimeAsync(0);
  await done;

  expect(messages.filter((message) => message.type === "spooled")).toEqual([
    expect.objectContaining({ type: "spooled", updateId: 44 }),
  ]);
  expect(pollBodies[1]?.offset).toBe(45);
  expect(pollBodies.map((body) => body.timeout)).toEqual([0, 1]);
});

it("fetches the same updates again when a batch spool has an unknown outcome", async () => {
  const error = "PostgreSQL connection lost outcome unknown";
  const runtime = createRuntime(
    [
      jsonResponse(200, { ok: true, result: [{ update_id: 42 }, { update_id: 44 }] }),
      jsonResponse(200, { ok: true, result: [{ update_id: 42 }, { update_id: 44 }] }),
      emptyPoll(),
    ],
    {
      initialUpdateId: 40,
      rejectAdmission: error,
      stopAfterPollSuccesses: 2,
      acknowledge: async () => 44,
    },
  );

  await Promise.all([runtime.done, vi.advanceTimersByTimeAsync(1_000)]);

  expect(runtime.elapsed()).toEqual([0, 1_000, 1_000]);
  expect(runtime.pollBodies.map((body) => body.offset)).toEqual([41, 41, 45]);
  expect(runtime.messages.filter((message) => message.type === "spooled")).toEqual([
    expect.objectContaining({ updateId: 44 }),
  ]);
  expect(runtime.messages.filter((message) => message.type === "poll-success")).toEqual([
    expect.objectContaining({ count: 2 }),
    expect.objectContaining({ count: 0 }),
  ]);
  expectMessage(runtime.messages, { type: "poll-error", message: error });
});

it("confirms a response whose update ids restarted below the previous offset", async () => {
  const { pollBodies, done } = createRuntime(
    [jsonResponse(200, { ok: true, result: [{ update_id: 30_739_880 }] }), emptyPoll()],
    {
      stopAfterPollSuccesses: 2,
      initialUpdateId: 879_582_717,
      acknowledge: async () => 30_739_880,
    },
  );
  await flushRuntime();
  await vi.advanceTimersByTimeAsync(0);
  await done;

  expect(pollBodies.map((body) => body.offset)).toEqual([879_582_718, 30_739_881]);
});

it("honors Telegram retry_after for getUpdates 429 responses", async () => {
  const runtime = createRuntime([
    errorPoll(429, "Too Many Requests: retry after 0.05", { retry_after: 0.05 }),
    emptyPoll(),
  ]);

  expect(runtime.calls).toHaveLength(1);
  await flushRuntime();
  expectMessage(runtime.messages, { type: "poll-error", errorCode: 429, retryAfterMs: 50 });
  await vi.advanceTimersByTimeAsync(49);
  expect(runtime.calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await runtime.done;

  expect(runtime.calls).toHaveLength(2);
  expect(runtime.elapsed()).toEqual([0, 50]);
  expectMessage(runtime.messages, { type: "poll-success", count: 0 });
});

it.each([
  {
    name: "non-JSON",
    response: () =>
      new Response("<html>Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
  },
  { name: "JSON-null", response: () => jsonResponse(502, null) },
])("retries a $name getUpdates 502 response as a server error", async ({ response }) => {
  const runtime = createRuntime([response(), emptyPoll()]);

  expect(runtime.calls).toHaveLength(1);
  await flushRuntime();
  expectMessage(runtime.messages, {
    type: "poll-error",
    errorCode: 502,
    message: "Telegram getUpdates failed with HTTP 502",
  });
  await vi.advanceTimersByTimeAsync(1000);
  await runtime.done;

  expect(runtime.calls).toHaveLength(2);
});

it("propagates getUpdates 409 responses to the parent", async () => {
  const runtime = createRuntime([
    errorPoll(409, "Conflict: terminated by other getUpdates request"),
  ]);

  await expect(runtime.done).rejects.toThrow("Conflict: terminated by other getUpdates request");
  expectMessage(runtime.messages, { type: "poll-error", errorCode: 409 });
});
