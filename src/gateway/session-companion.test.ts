import { afterEach, expect, it, vi } from "vitest";
import {
  SESSION_COMPANION_MAX_EXCHANGE_BYTES,
  SESSION_COMPANION_MAX_MS,
} from "../../packages/gateway-protocol/src/session-companion-contract.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { listReadOnlyCoreToolIds } from "../agents/core-tool-facts.js";
import { AgentHarnessPreflightError } from "../agents/harness/errors.js";
import type { runSessionSideFork as RunSessionSideFork } from "../agents/session-side-fork.js";
import { SideQuestionUnavailableError } from "../agents/session-side-fork.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import { trimSessionCompanionExchanges } from "./session-companion-state.js";
import { createSessionCompanion, type SessionCompanionService } from "./session-companion.js";
import { notifyGatewaySessionReset } from "./session-reset-notifications.js";

type ForkParams = Parameters<typeof RunSessionSideFork>[0];
const runSessionSideFork = vi.hoisted(() =>
  vi.fn(async (_params: ForkParams) => ({ text: "Forked answer." })),
);
vi.mock("../agents/session-side-fork.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-side-fork.js")>()),
  runSessionSideFork,
}));

const cfg = {
  agents: { defaults: { model: "test-provider/session-model" }, entries: { main: {} } },
} as OpenClawConfig;
const sessionKey = "agent:main:main";
const target = { agentId: "main", sessionKey, ownerId: "profile:alice" };
const entry = (sessionId = "session-1"): SessionEntry => ({ sessionId, updatedAt: 1 });

const services: SessionCompanionService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) {
    service.dispose();
  }
  runSessionSideFork.mockReset();
  runSessionSideFork.mockImplementation(async () => ({ text: "Forked answer." }));
  vi.useRealTimers();
});

function createHarness(clock = createGatewaySchedulerClock(100)) {
  const service = createSessionCompanion({
    getConfig: () => cfg,
    scheduler: createTestGatewayScheduler(clock.clock),
  });
  services.push(service);
  const ask = (
    question: string,
    overrides: Partial<Parameters<SessionCompanionService["ask"]>[0]> = {},
  ) =>
    service.ask({
      ...target,
      storePath: "/tmp/openclaw-test-store",
      connId: "conn-1",
      readEntry: async () => entry(),
      question,
      readOnlyViewer: false,
      modelSupportsImages: async () => true,
      assertSourceCurrent: () => {},
      ...overrides,
    });
  const state = (sessionId = "session-1") => service.state({ ...target, entry: entry(sessionId) });
  return { service, ask, state, clock };
}

const untilAborted = (params: ForkParams) =>
  new Promise<never>((_, reject) => {
    params.opts?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
  });
const lastFork = () => runSessionSideFork.mock.lastCall?.[0] as ForkParams;

it("forks the session on its own model as a concurrent read-only side question", async () => {
  const { ask, state } = createHarness();

  await expect(ask("Why did it fail?")).resolves.toEqual({ answer: "Forked answer.", ts: 100 });

  expect(runSessionSideFork).toHaveBeenCalledOnce();
  expect(lastFork()).toMatchObject({
    owner: "side-chat",
    concurrentOwner: true,
    readOnly: true,
    provider: "test-provider",
    model: "session-model",
    tools: [],
    optionalTools: listReadOnlyCoreToolIds(),
    sessionKey,
    storePath: "/tmp/openclaw-test-store",
    sessionEntry: { sessionId: "session-1" },
    question: "Why did it fail?",
    prompt: { sideQuestion: "Why did it fail?" },
    opts: { timeoutOverrideMs: SESSION_COMPANION_MAX_MS },
  });
  expect(state()).toEqual({
    exchanges: [{ question: "Why did it fail?", answer: "Forked answer.", ts: 100 }],
    defaultModel: "test-provider/session-model",
  });
});

it("carries earlier exchanges and the selection after the cached prefix", async () => {
  const { ask } = createHarness();
  await ask("First?");
  runSessionSideFork.mockResolvedValueOnce({ text: "Second answer." });

  await ask("And then?", { selectionContext: "> quoted line" });

  const { question, prompt } = lastFork();
  expect(prompt).toEqual({ sideQuestion: question });
  expect(question).toBe(
    [
      "Earlier questions in this side chat (reference only):",
      "<side_chat_history>",
      "Q: First?",
      "A: Forked answer.",
      "</side_chat_history>",
      "",
      "Text the user selected in the conversation (reference only):",
      "<selection>",
      "> quoted line",
      "</selection>",
      "",
      "And then?",
    ].join("\n"),
  );
});

it("gives read-only viewers no tools and answers on an explicit model override", async () => {
  const { ask } = createHarness();

  await ask("What changed?", {
    readOnlyViewer: true,
    resolveModel: async () => ({ provider: "other-provider", model: "other-model" }),
  });

  expect(lastFork()).toMatchObject({
    optionalTools: [],
    provider: "other-provider",
    model: "other-model",
  });
});

it("refuses an image on a text-only model before forking", async () => {
  const { ask, state } = createHarness();
  const image = {
    mimeType: "image/png",
    content:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=",
  };

  await expect(
    ask("What does this show?", {
      attachments: [image],
      modelSupportsImages: async () => false,
    }),
  ).rejects.toMatchObject({ reason: "image-input-unsupported" });
  expect(runSessionSideFork).not.toHaveBeenCalled();

  await ask("What does this show?", { attachments: [image] });
  expect(lastFork().images).toEqual([expect.objectContaining({ mimeType: "image/png" })]);
  expect(state().exchanges).toHaveLength(1);
});

it("keeps only the shortened answer without cutting through a link", async () => {
  const { ask, state } = createHarness();
  const link = `https://example.test/${"x".repeat(2_000)}`;
  await ask(link);
  const prefix = "🦞".repeat(12_000);
  runSessionSideFork.mockResolvedValueOnce({ text: `${prefix}\n${link}` });

  const { answer } = await ask("List everything");

  expect(answer).toBe(`${prefix}\n\nSide chat shortened this answer. Ask for a smaller section.`);
  expect(Buffer.byteLength(answer) + Buffer.byteLength("List everything")).toBeLessThanOrEqual(
    SESSION_COMPANION_MAX_EXCHANGE_BYTES,
  );
  expect(state().exchanges.map((exchange) => exchange.question)).toEqual(["List everything"]);
  expect(state().exchanges[0]?.answer).toBe(answer);
});

it.each([
  ["no-context", "context-unavailable"],
  ["runtime-unsupported", "model-unavailable"],
  ["tool-policy", "model-unavailable"],
  ["empty-answer", "unavailable"],
] as const)(
  "maps an unavailable fork (%s) to %s and keeps the thread clean",
  async (reason, mapped) => {
    const { ask, state } = createHarness();
    runSessionSideFork.mockRejectedValueOnce(new SideQuestionUnavailableError(reason, "nope"));

    await expect(ask("Why?")).rejects.toMatchObject({ reason: mapped });
    expect(state().exchanges).toEqual([]);
  },
);

it("shows the native runtime's own reason instead of a generic failure", async () => {
  runSessionSideFork.mockRejectedValue(
    new AgentHarnessPreflightError("internal detail", { userMessage: "Send a message first." }),
  );
  const { ask } = createHarness();
  await expect(ask("Why?")).rejects.toMatchObject({
    reason: "unavailable",
    message: "Send a message first.",
  });
});

it("refuses a missing session before forking", async () => {
  const { ask } = createHarness();
  await expect(ask("Why?", { readEntry: async () => undefined })).rejects.toMatchObject({
    reason: "session-missing",
  });
  expect(runSessionSideFork).not.toHaveBeenCalled();
});

it("answers one question per thread, stops only the named ask, then permits retry", async () => {
  const { ask, service } = createHarness();
  const started = createDeferredCore();
  runSessionSideFork.mockImplementationOnce(async (params) => {
    started.resolve();
    return await untilAborted(params);
  });
  const first = ask("Long question?", { askId: "ask-1" });
  await started.promise;

  await expect(ask("Second?")).rejects.toMatchObject({ reason: "busy" });
  expect(service.reset({ ...target, cancelAskId: "other" })).toBe(false);
  expect(service.reset({ ...target, cancelAskId: "ask-1" })).toBe(true);
  await expect(first).rejects.toMatchObject({ reason: "stopped" });

  await expect(ask("Retry?")).resolves.toMatchObject({ answer: "Forked answer." });
});

it("stops an ask whose session read stalls and frees the thread", async () => {
  const { ask, service } = createHarness();
  const stalled = ask("Stalled?", {
    askId: "ask-1",
    readEntry: () => new Promise<never>(() => {}),
  });

  expect(service.reset({ ...target, cancelAskId: "ask-1" })).toBe(true);
  await expect(stalled).rejects.toMatchObject({ reason: "stopped" });
  expect(runSessionSideFork).not.toHaveBeenCalled();
  await expect(ask("Retry?")).resolves.toMatchObject({ answer: "Forked answer." });
});

it("stops an explicit-model ask while the model catalog is still loading", async () => {
  const { ask, service } = createHarness();
  const stalled = ask("Which model?", {
    askId: "ask-1",
    resolveModel: () => new Promise<never>(() => {}),
  });

  expect(service.reset({ ...target, cancelAskId: "ask-1" })).toBe(true);
  await expect(stalled).rejects.toMatchObject({ reason: "stopped" });
  expect(runSessionSideFork).not.toHaveBeenCalled();
});

it("times out after the Side chat limit even when the fork stalls and ignores abort", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { ask } = createHarness();
  // A fork stuck before it watches the signal, such as during runtime acquisition.
  runSessionSideFork.mockImplementationOnce(() => new Promise<never>(() => {}));
  const pending = ask("Slow?");
  const settled = expect(pending).rejects.toBeInstanceOf(SessionCompanionAskError);
  await vi.advanceTimersByTimeAsync(SESSION_COMPANION_MAX_MS);
  await settled;
  await expect(pending).rejects.toMatchObject({ reason: "timeout" });
  // The thread is free again rather than stuck busy behind the stalled fork.
  await expect(ask("Retry?")).resolves.toMatchObject({ answer: "Forked answer." });
});

it("starts a fresh thread when the session is replaced", async () => {
  const { ask, state } = createHarness();
  await ask("Old session?");

  await ask("New session?", { readEntry: async () => entry("session-2") });

  expect(lastFork().question).toBe("New session?");
  expect(state("session-2").exchanges.map(({ question }) => question)).toEqual(["New session?"]);
});

it.each(["reset", "delete", "clear"] as const)("drops the thread on %s", async (change) => {
  const { ask, state, service } = createHarness();
  await ask("Before?");
  const started = createDeferredCore();
  const answer = createDeferredCore<{ text: string }>();
  runSessionSideFork.mockImplementationOnce(() => {
    started.resolve();
    return answer.promise;
  });
  const active = ask("Pending?");
  await started.promise;
  if (change === "reset") {
    notifyGatewaySessionReset(sessionKey, "main");
  } else if (change === "delete") {
    emitSessionIdentityMutation({
      databaseIdentity: "test",
      agentId: "main",
      kind: "delete",
      previous: { sessionId: "session-1", sessionKeys: [sessionKey] },
    } as Parameters<typeof emitSessionIdentityMutation>[0]);
  } else {
    service.reset(target);
  }
  answer.resolve({ text: "Late answer" });
  await expect(active).rejects.toMatchObject({
    reason: change === "clear" ? "unavailable" : "context-unavailable",
  });
  expect(lastFork().opts?.abortSignal?.aborted).toBe(true);
  expect(state().exchanges).toEqual([]);
});

it("keeps each person's thread private", async () => {
  const { ask, service } = createHarness();
  await ask("Alice's question?");
  expect(service.state({ ...target, ownerId: "profile:bob", entry: entry() }).exchanges).toEqual(
    [],
  );
});

it("sweeps idle threads after two hours", async () => {
  const clock = createGatewaySchedulerClock(100);
  const { ask, state } = createHarness(clock);
  await ask("Before idle?");
  await clock.advanceBy(2 * 60 * 60_000 + 10 * 60_000);
  expect(state().exchanges).toEqual([]);
});

it("caps replay by exchange count and UTF-8 bytes", () => {
  const many = Array.from({ length: 30 }, (_, index) => ({
    question: `q${index}`,
    answer: "a",
    ts: index,
  }));
  trimSessionCompanionExchanges(many);
  expect(many).toHaveLength(24);
  expect(many[0]?.question).toBe("q6");

  const large = Array.from({ length: 4 }, (_, index) => ({
    question: `q${index}`,
    answer: "é".repeat(8 * 1024),
    ts: index,
  }));
  trimSessionCompanionExchanges(large);
  expect(large.map(({ question }) => question)).toEqual(["q2", "q3"]);
});

it("bounds questions per connection and says when to retry", async () => {
  const { ask } = createHarness();
  for (const question of ["One?", "Two?", "Three?", "Four?"]) {
    await ask(question);
  }

  await expect(ask("Five?").catch((error: unknown) => error)).resolves.toMatchObject({
    reason: "rate-limited",
    retryAfterMs: 60_000,
  });
  // Another connection still has its own budget.
  await expect(ask("Five?", { connId: "conn-2" })).resolves.toMatchObject({
    answer: "Forked answer.",
  });
  expect(runSessionSideFork).toHaveBeenCalledTimes(5);
});

it("limits billable Side chat questions across connections before starting another fork", async () => {
  const { ask } = createHarness();
  for (let i = 0; i < 12; i++) {
    await ask("Why?", { connId: `conn-${i}`, sessionKey: `agent:main:session-${i}` });
  }
  await expect(ask("One more?", { connId: "new-connection" })).rejects.toMatchObject({
    reason: "rate-limited",
    retryAfterMs: 60_000,
  });
  expect(runSessionSideFork).toHaveBeenCalledTimes(12);
});

it("refuses a session model the person's role cannot use instead of failing generically", async () => {
  const { ask } = createHarness();
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "companion-viewer",
    scopes: ["operator.read"],
    signal: new AbortController().signal,
    modelPolicy: { models: [], allows: () => false },
  });

  await expect(
    ask("Why?", { operatorAuthority }).catch((error: unknown) => error),
  ).resolves.toMatchObject({
    reason: "model-unavailable",
  });
  expect(runSessionSideFork).not.toHaveBeenCalled();
});
