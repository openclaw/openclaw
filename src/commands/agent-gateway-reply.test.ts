import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../runtime.js";
import { RUN_LIMIT_TEXT } from "../shared/run-limit-text.js";
import { createYieldFollower, printGatewayAgentReply } from "./agent-gateway-reply.js";

afterEach(() => {
  process.exitCode = undefined;
});

it("keeps a deadline outcome when a follow-up result arrives after it", async () => {
  const sessionKey = "agent:main:main";
  const written: unknown[] = [];
  const runtime: RuntimeEnv = {
    log: (line) => written.push(JSON.parse(String(line))),
    error: vi.fn(),
    exit: vi.fn(),
  };
  const follower = createYieldFollower({ json: true, runtime });
  const connection = new AbortController();
  const read = Promise.withResolvers<unknown>();
  const followed = follower.follow({
    turn: {},
    envelope: { ok: true },
    sessionKey,
    connection: connection.signal,
    outstandingChildRunIds: ["child-run"],
    readRun: () => read.promise,
  });
  const lifecycle = (runId: string, phase: string) =>
    follower.onEvent({
      type: "event",
      event: "agent",
      payload: { runId, sessionKey, stream: "lifecycle", data: { phase } },
    });
  lifecycle("child-run", "end");
  lifecycle("follow-up-run", "start");
  lifecycle("follow-up-run", "end");
  connection.abort();
  await expect(followed).resolves.toBe(true);
  read.resolve({ status: "ok", payloads: [{ text: "LATE-REPLY" }] });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  follower.finish(sessionKey, []);

  expect(written).toMatchObject([{ ok: false }]);
  expect(JSON.stringify(written)).not.toContain("LATE-REPLY");
  expect(process.exitCode).toBe(1);
});

it.each([
  { json: false, advised: true },
  { json: true, advised: true },
  { json: false, advised: false },
  { json: true, advised: false },
])("advises on the run limit only when it ended the run: %j", async ({ json, advised }) => {
  const runtime: RuntimeEnv = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  const reply = {
    status: advised ? "timeout" : "ok",
    result: {
      payloads: [{ text: RUN_LIMIT_TEXT }],
      meta: {
        durationMs: 10_000,
        ...(advised
          ? { error: { kind: "incomplete_turn" as const, message: RUN_LIMIT_TEXT } }
          : {}),
      },
    },
  };
  await printGatewayAgentReply(reply, { json }, runtime);
  expect(vi.mocked(runtime.error).mock.calls).toEqual(
    advised ? [[expect.stringMatching(/after 10s\. Raise it with `--timeout <seconds>`/)]] : [],
  );
});
