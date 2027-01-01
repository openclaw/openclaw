import type { AgentSession, AgentSessionMessage } from "openai/resources/beta/agents/agents";
import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred as deferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAttemptParams } from "./agentsapi-attempt.test-helpers.js";
import { AgentsApiClient, type AgentsApiEvent, type AgentsApiItem } from "./agentsapi-client.js";
import { AgentsApiMessageProjection } from "./agentsapi-messages.js";
import { createAgentsApiSession } from "./agentsapi-session.js";
import { createHostedSession, createModel, createTurn } from "./agentsapi.test-support.js";

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock:
    vi.fn<typeof import("openclaw/plugin-sdk/ssrf-runtime").fetchWithSsrFGuard>(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

type GuardedRequest = Parameters<
  typeof import("openclaw/plugin-sdk/ssrf-runtime").fetchWithSsrFGuard
>[0];
let controller: AbortController;
let stream: ReturnType<typeof createEventStream>;
let submitted: ReturnType<typeof deferred<void>>;
let savedTurns: Turn[];
let savedItems: AgentsApiItem[];
let savedSession: AgentSession;
let inputTypes: string[];
let post: (type: string, request: GuardedRequest) => Response | Promise<Response>;
let read: (url: string, signal?: AbortSignal) => Response | Promise<Response>;

beforeEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  controller = new AbortController();
  stream = createEventStream();
  submitted = deferred<void>();
  savedTurns = [];
  savedItems = [];
  savedSession = createHostedSession("in_progress");
  inputTypes = [];
  post = () => Response.json({});
  read = savedStateResponse;
  fetchWithSsrFGuardMock.mockImplementation(async (request) => {
    request.beforeRequest?.();
    let response: Response;
    if (request.init?.method === "POST") {
      const body: unknown = await new Request(request.url, request.init).json();
      const { events } = z
        .object({ events: z.array(z.object({ type: z.string() })).nonempty() })
        .parse(body);
      inputTypes.push(...events.map((event) => event.type));
      response = await post(events[0]!.type, request);
    } else if (new Headers(request.init?.headers).get("accept") === "text/event-stream") {
      response = stream.response(request.signal);
    } else {
      response = await read(request.url, request.signal);
    }
    return { response, finalUrl: request.url, release: async () => {} };
  });
});

afterEach(() => vi.useRealTimers());

describe("Agents API native session receipts", () => {
  it("preserves partial cache measurements across a reconnect and saved usage replay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { projection } = createProjection();
    const { session, result } = startSession(
      createSession({}, async (event) => {
        await projection.observe(event);
        stream.observe(event);
      }),
    );
    try {
      await submitted.promise;
      const first = createTurn({ id: "turn-a", usage: makeUsage(100, 20, 5, 1) });
      savedTurns = [first, createTurn({ status: "in_progress", completed_at: null })];
      const completed = { type: "agent.session.turn.completed", turn: first };
      await stream.send(completed);
      const reconnected = stream.nextSubscription();
      stream.disconnect();
      await vi.advanceTimersByTimeAsync(500);
      await reconnected;
      await stream.send(completed);
      await stream.send({
        type: "agent.session.turn.completed",
        turn: createTurn(),
        usage: { input_tokens: 50, output_tokens: 3, total_tokens: 53 },
      });
      // Wait for the terminal event's saved-state read before publishing the idle receipt.
      await stream.send({ type: "fixture.recovery_barrier" });
      expect(projection.takeUsage()).toMatchObject({
        input: 130,
        cacheRead: 20,
        cacheUnmeasuredInput: 50,
        output: 8,
        total: 158,
      });
      completeSavedState();
      const updated = createTurn({ id: first.id, usage: makeUsage(120, 30, 6, 2) });
      savedTurns = [updated, createTurn()];
      await stream.send({ type: "agent.session.idle" });
      await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
      read = (url) =>
        new URL(url).pathname.endsWith("/turns")
          ? Response.json({
              data: [
                first,
                updated,
                {
                  ...createTurn(),
                  usage: { input_tokens: 50, output_tokens: 3, total_tokens: 53 },
                },
              ],
              has_more: false,
            })
          : savedStateResponse(url);
      projection.recordUsage(usageModel, await session.readUsageTurns());
      expect(projection.takeUsage()).toMatchObject({
        input: 140,
        cacheRead: 30,
        cacheUnmeasuredInput: 50,
        output: 9,
        total: 179,
        reasoningTokens: 2,
      });
      expect(projection.reply.assistantUsage).toMatchObject({
        input: 140,
        cacheRead: 30,
        cacheUnmeasuredInput: 50,
        output: 9,
        totalTokens: 179,
      });
      expect(inputTypes).toEqual(["agent.session.input.message"]);
    } finally {
      await abortSession(session, result);
    }
  });
  it.each(["idle", "disconnect"] as const)(
    "reconciles late terminal records after %s without another native event or input",
    async (boundary) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { session, result } = startSession();
      try {
        await submitted.promise;
        await stream.send({ type: "agent.session.in_progress" });
        const healthyRequests = fetchWithSsrFGuardMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(healthyRequests);
        if (boundary === "idle") {
          await stream.send({ type: "agent.session.idle" });
        } else {
          const reconnected = stream.nextSubscription();
          stream.disconnect();
          await vi.advanceTimersByTimeAsync(500);
          await reconnected;
        }
        await stream.send({ type: "fixture.recovery_barrier" });
        await vi.advanceTimersByTimeAsync(999);
        expect(session.isSettled()).toBe(false);
        completeSavedState();
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
        expect(inputTypes).toEqual(["agent.session.input.message"]);
      } finally {
        await abortSession(session, result);
      }
    },
  );
  it("waits for session idle and the admitted input receipt after the root turn completes", async () => {
    const { session, result } = startSession();
    await submitted.promise;

    const createdTurn = createTurn({ status: "in_progress", completed_at: null });
    savedTurns = [createdTurn];
    await stream.send({ type: "agent.session.turn.created", turn: createdTurn });
    const completedTurn = createTurn();
    savedTurns = [completedTurn];
    await stream.send({ type: "agent.session.turn.completed", turn: completedTurn });
    await stream.send({ type: "agent.session.in_progress" });
    expect(session.isSettled()).toBe(false);

    savedSession = createHostedSession("idle");
    savedItems = [createSavedMessage("assistant-fixture", "assistant", "Fixture reply")];
    await stream.send({ type: "agent.session.idle" });
    await stream.send({
      type: "agent.session.turn.output_text.done",
      item_id: "assistant-fixture",
      content_index: 0,
      text: "Fixture reply",
    });
    expect(session.isSettled()).toBe(false);

    const inputReceipt = createSavedMessage("input-fixture", "user", "Fixture prompt");
    savedItems = [inputReceipt, ...savedItems];
    await stream.send({ type: "agent.session.turn.item.done", item: inputReceipt });

    await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" }, cancelled: false });
    expect(session.isSettled()).toBe(true);
    await session.close();
  });

  it.each(["active", "completed", "completes before input"] as const)(
    "settles a continuation with a %s prior root on its late input receipt",
    async (priorStatus) => {
      const historicalTurn = createTurn({ id: "turn-history" });
      const priorTurn = createTurn({
        id: "turn-prior",
        status: priorStatus === "completed" ? "completed" : "in_progress",
        completed_at: priorStatus === "completed" ? 2 : null,
      });
      const currentTurn = createTurn({
        id: priorStatus === "active" ? priorTurn.id : "turn-current",
      });
      const historicalInput = createInput("input-history", historicalTurn.id);
      const priorInput = createInput("input-prior", priorTurn.id);
      const priorCommand: AgentsApiItem = {
        id: "command-prior",
        type: "command_execution",
        turn_id: priorTurn.id,
        command: "fixture-worker",
        status: "in_progress",
      };
      const continuationInput = createInput("input-continuation", currentTurn.id);
      savedTurns = [historicalTurn, priorTurn];
      savedItems = [historicalInput, priorInput, priorCommand];
      post = () => {
        savedTurns = [historicalTurn, { ...priorTurn, status: "completed" }];
        if (currentTurn.id !== priorTurn.id) {
          savedTurns.push(currentTurn);
        }
        savedItems = [
          historicalInput,
          priorInput,
          { ...priorCommand, status: "completed", exit_code: 0, output: "Worker result" },
        ];
        savedSession = createHostedSession("idle");
        return Response.json({});
      };
      const onReconcile = vi.fn(async (_turn: Turn, _items: AgentsApiItem[]) => {});
      const onReconcileHistory = vi.fn(async () => {});
      const observedEvents: AgentsApiEvent[] = [];
      const { session, result } = startSession(
        createSession({ onReconcile, onReconcileHistory }, (event) => {
          observedEvents.push(event);
          stream.observe(event);
        }),
        "Continue existing work",
      );
      try {
        await submitted.promise;
        void stream.send({ type: "agent.session.turn.completed", turn: historicalTurn });
        void stream.send({ type: "agent.session.turn.item.done", item: priorInput });
        await stream.send({ type: "agent.session.idle" });
        await stream.send({ type: "agent.session.in_progress" });
        expect(session.isSettled()).toBe(false);

        savedItems.push(continuationInput);
        void stream.send({ type: "agent.session.turn.item.done", item: continuationInput });
        const outcome = await Promise.race([
          result.then((value) => ({ kind: "settled", value })),
          stream.send({ type: "agent.session.in_progress" }).then(() => ({ kind: "waiting" })),
        ]);
        expect(outcome).toMatchObject({ kind: "settled", value: { turn: { id: currentTurn.id } } });
        expect(inputTypes).toEqual(["agent.session.input.message"]);
        expect(onReconcile.mock.calls.map(([turn]) => turn.id)).toEqual(
          {
            active: [priorTurn.id, priorTurn.id],
            completed: [currentTurn.id],
            "completes before input": [priorTurn.id, currentTurn.id, priorTurn.id, currentTurn.id],
          }[priorStatus],
        );
        if (priorStatus !== "completed") {
          expect(onReconcile.mock.calls[0]?.[1]).toContainEqual({
            ...priorCommand,
            status: "completed",
            exit_code: 0,
            output: "Worker result",
          });
        }
        expect(onReconcileHistory).toHaveBeenCalledWith(
          expect.arrayContaining([{ turn: historicalTurn, items: [historicalInput] }]),
        );
        expect(observedEvents.filter((event) => event.turn)).toEqual([]);
      } finally {
        await abortSession(session, result);
      }
    },
  );

  it("continues when an external executor satisfies its connection action", async () => {
    savedSession.environment = {
      type: "self_hosted",
      id: "environment-fixture",
      workspace_directory: "/fixture/workspace",
      remote_url: "wss://executor.invalid/session-fixture",
      capability_directories: [],
    };
    const { session, result } = startSession();
    await submitted.promise;
    savedSession = {
      ...savedSession,
      status: "requires_action",
      required_actions: [{ type: "environment_connection", environment_id: "environment-fixture" }],
    };
    await stream.send({ type: "agent.session.requires_action" });
    savedSession = { ...savedSession, status: "idle", required_actions: [] };
    completeSavedState();
    await stream.send({ type: "agent.session.idle" });
    await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
    expect(inputTypes).toEqual(["agent.session.input.message"]);
    await session.close();
  });

  it("surfaces a rejected input without waiting for another stream event or resubmitting it", async () => {
    savedSession = createHostedSession("idle");
    post = (type) =>
      type === "agent.session.input.message"
        ? Response.json(
            { error: { message: "Fixture input rejected", type: "invalid_request_error" } },
            { status: 400 },
          )
        : Response.json({});
    const session = createSession();
    await expect(runSession(session)).rejects.toThrow("Fixture input rejected");
    await expect(session.close()).rejects.toThrow("Fixture input rejected");
    expect(inputTypes).toEqual(["agent.session.input.message", "agent.session.input.cancel"]);
  });

  it.each([false, true])(
    "fails only for a currently failed session (failed: %s)",
    async (failed) => {
      const { session, result } = startSession();
      await submitted.promise;
      if (failed) {
        savedSession = { ...savedSession, status: "failed", error: "Fixture terminal failure" };
      }
      await stream.send({ type: "agent.session.failed" });
      if (failed) {
        await expect(result).rejects.toThrow("Fixture terminal failure");
      } else {
        await stream.send({ type: "agent.session.in_progress" });
        completeSavedState();
        await stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
      }
      await session.close();
    },
  );

  it("acknowledges a recovered answer before prior history finishes without resubmitting", async () => {
    completeSavedState();
    savedTurns.unshift(createTurn({ id: "earlier" }));
    savedItems.push(createSavedMessage("answer", "assistant", "Finished"));
    const reading = deferred<void>();
    const release = deferred<void>();
    const observed: string[] = [];
    const connected = stream.nextSubscription().then(() => observed.push("connected"));
    const { session, result } = startSession(
      createSession({
        countUndeliveredInputs: async () => 1,
        onFirstEvent: () => {
          observed.push("progress");
        },
        onReconcileHistory: async () => {
          reading.resolve();
          await release.promise;
          observed.push("history");
        },
        onReconcile: async (turn) => {
          observed.push(turn.id);
        },
      }),
    );
    try {
      await Promise.all([connected, reading.promise]);
      expect(observed).toEqual(["connected", "progress"]);
      release.resolve();
      await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
      expect(observed).toEqual(["connected", "progress", "history", "turn-fixture"]);
      expect(inputTypes).toEqual([]);
    } finally {
      release.resolve();
      await abortSession(session, result);
    }
  });

  it.each([
    { configured: undefined, expected: 30_000 },
    { configured: 0, expected: 30_000 },
    { configured: 250, expected: 250 },
    { configured: 75_000, expected: 75_000 },
    { configured: 75_000, expected: 75_000, cancel: true },
  ])(
    "bounds prior history at $expected ms without replay (configured=$configured, cancel=$cancel)",
    async ({ configured, expected, cancel }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const deadline = new AbortController();
        setTimeout(() => deadline.abort(), ms);
        return deadline.signal;
      });
      const prior = createTurn({ id: "previous" });
      savedTurns = [prior];
      const waiting = deferred<AbortSignal>();
      read = (url, signal) => {
        const { pathname, searchParams } = new URL(url);
        if (
          pathname.endsWith("/turns") &&
          searchParams.get("order") === "asc" &&
          !searchParams.has("after")
        ) {
          if (!signal) {
            throw new Error("Expected a cancellable history request");
          }
          waiting.resolve(signal);
          return new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("History read stopped")), {
              once: true,
            });
          });
        }
        return savedStateResponse(url);
      };
      const onPriorHistoryError = vi.fn();
      const { session, result } = startSession(
        createSession({
          config:
            configured === undefined
              ? {}
              : { timeouts: { "plugin.agentsapi.prior-history": configured } },
          onReconcileHistory: async () => {},
          onPriorHistoryError,
        }),
      );
      try {
        const [signal] = await Promise.all([waiting.promise, submitted.promise]);
        completeSavedState();
        savedTurns.unshift(prior);
        await vi.advanceTimersByTimeAsync(cancel ? 1 : expected - 1);
        expect(signal.aborted).toBe(false);
        if (cancel) {
          const reason = new Error("Stop the attempt");
          controller.abort(reason);
          await expect(result).rejects.toBe(reason);
          await session.close();
          expect(onPriorHistoryError).not.toHaveBeenCalled();
          expect(inputTypes).toEqual(["agent.session.input.message", "agent.session.input.cancel"]);
        } else {
          await vi.advanceTimersByTimeAsync(1);
          expect(signal.aborted).toBe(true);
          await stream.send({ type: "agent.session.idle" });
          await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
          expect(onPriorHistoryError).toHaveBeenCalledOnce();
          expect(inputTypes).toEqual(["agent.session.input.message"]);
        }
        expect(signal.aborted).toBe(true);
      } finally {
        timeout.mockRestore();
        await abortSession(session, result);
      }
    },
  );

  it.each(
    ["release", "abort"].flatMap((action) => [false, true].map((delayed) => ({ action, delayed }))),
  )(
    "orders terminal reconciliation after pending prior history on stream failure ($action, delayed receipt: $delayed)",
    async ({ action, delayed }) => {
      const prior = createTurn({ id: "previous" });
      savedTurns = [prior];
      const reading = deferred<void>();
      const release = deferred<void>();
      const projected: string[] = [];
      const posted = deferred<void>();
      const receipt = deferred<Response>();
      if (delayed) {
        post = (type) => {
          if (type === "agent.session.input.message") {
            posted.resolve();
            return receipt.promise;
          }
          return Response.json({});
        };
      }
      const { session, result } = startSession(
        createSession({
          onReconcileHistory: async (entries) => {
            reading.resolve();
            await release.promise;
            projected.push(...entries.map(({ turn }) => turn.id));
          },
          onReconcile: async (turn) => {
            projected.push(turn.id);
          },
        }),
      );
      const cleanup = new AbortController();
      try {
        await Promise.all([reading.promise, delayed ? posted.promise : submitted.promise]);
        completeSavedState();
        savedTurns.unshift(prior);
        if (delayed) {
          void stream.send({ type: "agent.session.in_progress", session_id: "other" });
          await expect(result).rejects.toThrow("outside the requested session");
        } else {
          void stream.send({ type: "agent.session.turn.completed", turn: prior, turn_id: "other" });
          await expect(result).rejects.toThrow("different turn identities");
        }
        const closing = session.close();
        if (delayed) {
          expect(inputTypes).toEqual(["agent.session.input.message"]);
          receipt.resolve(Response.json({}));
        }
        await closing;
        expect(inputTypes).toEqual(["agent.session.input.message", "agent.session.input.cancel"]);
        const reconciled = session.reconcileAfterClose(cleanup.signal);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        if (action === "abort") {
          cleanup.abort();
          await expect(reconciled).rejects.toMatchObject({ name: "AbortError" });
          expect(projected).toEqual([]);
        } else {
          release.resolve();
          await reconciled;
          expect(projected).toEqual([prior.id, "turn-fixture"]);
        }
      } finally {
        receipt.resolve(Response.json({}));
        release.resolve();
        await abortSession(session, result);
      }
    },
  );

  it.each(
    ["idle", "in_progress", "requires_action"].flatMap((status) =>
      [false, true].flatMap((immediate) =>
        [false, true].map((acknowledged) => ({ status, immediate, acknowledged })),
      ),
    ),
  )(
    "does not count queued $status as progress on a pending message (immediate persistence: $immediate, acknowledged: $acknowledged)",
    async ({ status, immediate, acknowledged }) => {
      const previous = createTurn({ id: "prior" });
      savedTurns = [previous];
      const persist = deferred<void>();
      const persisted = deferred<void>();
      const posted = deferred<void>();
      const receipt = deferred<Response>();
      post = (type) => {
        if (type === "agent.session.input.message") {
          posted.resolve();
          return receipt.promise;
        }
        return Response.json({});
      };
      const onFirstEvent = vi.fn();
      const history = deferred<void>();
      const session = createSession({ onFirstEvent, onReconcileHistory: () => history.promise });
      const result = session.run(
        "Continue",
        async () => {
          persist.resolve();
          await persisted.promise;
        },
        () => submitted.resolve(),
      );
      void result.catch(() => {});
      try {
        await persist.promise;
        void stream.send({ type: "agent.session.turn.completed", turn: previous });
        void stream.send({ type: "agent.session." + status });
        if (!immediate) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
        persisted.resolve();
        await posted.promise;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(onFirstEvent).not.toHaveBeenCalled();
        if (acknowledged) {
          receipt.resolve(Response.json({}));
          await submitted.promise;
          await flushEvents();
          expect(onFirstEvent).not.toHaveBeenCalled();
        }
        completeSavedState();
        savedTurns.unshift(previous);
        void stream.send({ type: "agent.session.turn.in_progress", turn_id: "turn-fixture" });
        await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
        history.resolve();
        receipt.resolve(Response.json({}));
        await submitted.promise;
        void stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: "turn-fixture" } });
        expect(onFirstEvent).toHaveBeenCalledOnce();
        expect(inputTypes).toEqual(["agent.session.input.message"]);
      } finally {
        history.resolve();
        persisted.resolve();
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  function flushEvents() {
    return new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  async function startPendingMessage(onReconcileHistory?: () => Promise<void>) {
    const posted = deferred<void>();
    const receipt = deferred<Response>();
    post = (type) => {
      if (type === "agent.session.input.message") {
        posted.resolve();
        return receipt.promise;
      }
      return Response.json({});
    };
    const onFirstEvent = vi.fn();
    const observed: string[] = [];
    const { session, result } = startSession(
      createSession({ onFirstEvent, onReconcileHistory }, (event) => {
        observed.push(event.type);
        stream.observe(event);
      }),
    );
    await posted.promise;
    return { session, result, receipt, onFirstEvent, observed };
  }

  it("coalesces repeated item checks without losing a successor behind a held lookup", async () => {
    const previous = createTurn({ id: "previous" });
    savedTurns = [previous];
    savedItems = [{ ...createSavedMessage("old", "assistant", "Earlier"), turn_id: previous.id }];
    const history = deferred<void>();
    const reading = deferred<void>();
    const checking = deferred<void>();
    const release = deferred<void>();
    const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage(() => {
      reading.resolve();
      return history.promise;
    });
    try {
      await reading.promise;
      receipt.resolve(Response.json({}));
      await submitted.promise;
      let scans = 0;
      read = async (url) => {
        const response = savedStateResponse(url);
        if (new URL(url).pathname.endsWith("/items") && ++scans === 1) {
          checking.resolve();
          await release.promise;
        }
        return response;
      };
      const event = {
        type: "agent.session.turn.output_text.done",
        item_id: "old",
        text: "Earlier",
      };
      void stream.send(event);
      await checking.promise;
      for (let i = 0; i < 5; i++) {
        void stream.send(event);
      }
      await flushEvents();
      expect(onFirstEvent).not.toHaveBeenCalled();
      const current = createTurn();
      savedTurns.push(current);
      savedItems.push(
        createInput("new", current.id),
        createSavedMessage("answer", "assistant", "Done"),
      );
      void stream.send({ ...event, item_id: "answer", text: "Done" });
      await flushEvents();
      release.resolve();
      await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
      expect(scans).toBeLessThanOrEqual(3);
      expect(observed).toEqual([]);
      read = savedStateResponse;
      savedSession = createHostedSession("idle");
      history.resolve();
      void stream.send({ type: "agent.session.idle" });
      await expect(result).resolves.toMatchObject({ turn: { id: current.id } });
      expect(observed).toEqual([event.type, "agent.session.idle"]);
      expect(inputTypes).toEqual(["agent.session.input.message"]);
    } finally {
      read = savedStateResponse;
      release.resolve();
      history.resolve();
      receipt.resolve(Response.json({}));
      await abortSession(session, result);
    }
  });

  it.each(
    (["session", "turn", "prior input", "idle"] as const).flatMap((source) =>
      [false, true].map((buffered) => ({ source, buffered })),
    ),
  )(
    "requires current input while prior history is held after a joined receipt: $source (buffered=$buffered)",
    async ({ source, buffered }) => {
      const prior = createTurn({ id: "previous" });
      const joined = createTurn({ status: "in_progress", completed_at: null });
      const oldInput = createInput("old", joined.id);
      const input = createInput("new", joined.id);
      savedTurns = [prior, joined];
      savedItems = [oldInput];
      const history = deferred<void>();
      const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage(
        () => history.promise,
      );
      try {
        const activity = {
          session: { type: "agent.session.in_progress" },
          turn: { type: "agent.session.turn.in_progress", turn_id: joined.id },
          "prior input": { type: "agent.session.turn.item.done", item: oldInput },
          idle: { type: "agent.session.idle" },
        }[source];
        if (buffered) {
          void stream.send(activity);
          await flushEvents();
          expect(onFirstEvent).not.toHaveBeenCalled();
        }
        if (source === "idle") {
          savedItems.push(input);
        }
        receipt.resolve(Response.json({}));
        await submitted.promise;
        if (!buffered) {
          void stream.send(activity);
        }
        if (source !== "idle") {
          await flushEvents();
          expect(onFirstEvent).not.toHaveBeenCalled();
          void stream.send({ type: "agent.session.turn.item.added", item: input });
        }
        await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
        expect(observed).toEqual([]);
        savedItems = [oldInput, input];
        savedTurns = [prior, createTurn()];
        savedSession = createHostedSession("idle");
        history.resolve();
        await expect(result).resolves.toMatchObject({ turn: { id: joined.id } });
        expect(inputTypes).toEqual(["agent.session.input.message"]);
        expect(onFirstEvent).toHaveBeenCalledOnce();
      } finally {
        receipt.resolve(Response.json({}));
        history.resolve();
        await abortSession(session, result);
      }
    },
  );

  it("recognizes joined input from a replacement stream while prior history is pending", async () => {
    const prior = createTurn({ id: "previous" });
    const joined = createTurn({ status: "in_progress", completed_at: null });
    savedTurns = [prior, joined];
    savedItems = [createInput("old", joined.id)];
    const history = deferred<void>();
    const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage(
      () => history.promise,
    );
    try {
      receipt.resolve(Response.json({}));
      await submitted.promise;
      const connected = vi.fn();
      void stream.nextSubscription().then(connected);
      stream.disconnect();
      await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
      expect(onFirstEvent).not.toHaveBeenCalled();
      const input = createInput("new", joined.id);
      void stream.send({ type: "agent.session.turn.item.added", item: input });
      await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
      expect(observed).toEqual([]);
      savedItems.push(input);
      savedTurns = [prior, createTurn()];
      savedSession = createHostedSession("idle");
      history.resolve();
      await expect(result).resolves.toMatchObject({ turn: { id: joined.id } });
      expect(inputTypes).toEqual(["agent.session.input.message"]);
      expect(onFirstEvent).toHaveBeenCalledOnce();
    } finally {
      history.resolve();
      await abortSession(session, result);
    }
  });

  it.each([false, true])(
    "uses the admitted successor for progress without a second lookup (buffered=%s)",
    async (buffered) => {
      const prior = createTurn({ id: "previous" });
      const joined = createTurn({ status: "in_progress", completed_at: null });
      const next = createTurn({ id: "successor", status: "in_progress", completed_at: null });
      savedTurns = [prior, joined];
      savedItems = [createInput("old", joined.id)];
      const history = deferred<void>();
      const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage(
        () => history.promise,
      );
      try {
        const event = { type: "agent.session.turn.in_progress", turn_id: next.id };
        if (buffered) {
          void stream.send(event);
          await flushEvents();
        }
        receipt.resolve(Response.json({}));
        await submitted.promise;
        await flushEvents();
        expect(onFirstEvent).not.toHaveBeenCalled();
        if (!buffered) {
          history.resolve();
          await flushEvents();
        }
        savedTurns.push(next);
        let lookups = 0;
        read = (url) => {
          if (new URL(url).pathname.endsWith("/turns") && ++lookups > 1) {
            return Response.json({ error: { message: "redundant lookup" } }, { status: 400 });
          }
          return savedStateResponse(url);
        };
        if (buffered) {
          history.resolve();
        } else {
          void stream.send(event);
        }
        await vi.waitFor(() => expect(observed).toEqual([event.type]));
        expect(onFirstEvent).toHaveBeenCalledOnce();
        expect(lookups).toBe(1);
        read = savedStateResponse;
        savedItems.push(createInput("new", next.id));
        savedTurns = [prior, createTurn(), createTurn({ id: next.id })];
        savedSession = createHostedSession("idle");
        void stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: next.id } });
        expect(inputTypes).toEqual(["agent.session.input.message"]);
        expect(onFirstEvent).toHaveBeenCalledOnce();
      } finally {
        read = savedStateResponse;
        history.resolve();
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  it.each(["turn", "item", "prior input", "session", "settled root"] as const)(
    "requires new input for %s progress on a joined turn before the receipt",
    async (source) => {
      const previous = createTurn({ id: "previous" });
      const joined = createTurn({ status: "in_progress", completed_at: null });
      const priorInput = createInput("prior-input", joined.id);
      const command: AgentsApiItem = {
        type: "command_execution",
        id: "prior-command",
        turn_id: joined.id,
      };
      savedTurns = [previous, joined];
      savedItems = [priorInput, command];
      const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage();
      try {
        if (source === "settled root") {
          savedTurns = [previous, createTurn()];
        }
        const activity = {
          turn: { type: "agent.session.turn.in_progress", turn_id: joined.id },
          item: {
            type: "agent.output.command_execution_output.delta",
            item_id: command.id,
            delta: "old",
          },
          "prior input": { type: "agent.session.turn.item.done", item: priorInput },
          session: { type: "agent.session.in_progress" },
          "settled root": { type: "agent.session.turn.completed", turn: createTurn() },
        }[source];
        void stream.send(activity);
        await flushEvents();
        expect(session.isAvailable()).toBe(true);
        expect(onFirstEvent).not.toHaveBeenCalled();
        savedItems.push(createInput("new-input", joined.id));
        void stream.send(activity);
        await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
        expect(observed).toEqual([]);
        savedTurns = [previous, createTurn()];
        savedSession = createHostedSession("idle");
        receipt.resolve(Response.json({}));
        await expect(result).resolves.toMatchObject({ turn: { id: joined.id } });
        expect(inputTypes).toEqual(["agent.session.input.message"]);
        expect(onFirstEvent).toHaveBeenCalledOnce();
      } finally {
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  it.each(
    ["turns", "items"].flatMap((resource) =>
      [true, false].map((recovers) => ({ resource, recovers })),
    ),
  )(
    "rechecks a tagged event after a preliminary $resource failure (recovers: $recovers)",
    async ({ resource, recovers }) => {
      const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage();
      try {
        const current = createTurn({ status: "in_progress", completed_at: null });
        savedTurns = [current];
        const input = createInput("new-input", current.id);
        const reply = createSavedMessage("reply", "assistant", "reply");
        savedItems = [input, reply];
        const failed = deferred<void>();
        let attempts = 0;
        read = (url) => {
          if (new URL(url).pathname.endsWith("/" + resource)) {
            attempts++;
            failed.resolve();
            if (attempts === 1 || !recovers) {
              return Response.json(
                {
                  error: {
                    message: attempts === 1 ? "preliminary failure" : "authoritative failure",
                  },
                },
                { status: 503 },
              );
            }
          }
          return savedStateResponse(url);
        };
        const event =
          resource === "turns"
            ? { type: "agent.session.turn.in_progress", turn_id: current.id }
            : { type: "agent.session.turn.output_text.done", item_id: reply.id, text: "reply" };
        const delivered = stream.send(event);
        await failed.promise;
        await flushEvents();
        expect(onFirstEvent).not.toHaveBeenCalled();
        expect(observed).toEqual([]);
        receipt.resolve(Response.json({}));
        if (!recovers) {
          await expect(result).rejects.toThrow("authoritative failure");
          expect(observed).toEqual([]);
          expect(inputTypes).toEqual(["agent.session.input.message"]);
          return;
        }
        await Promise.race([result, delivered]);
        expect(attempts).toBe(2);
        expect(observed).toEqual([event.type]);
        savedTurns = [createTurn()];
        savedSession = createHostedSession("idle");
        void stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: current.id } });
        expect(observed).toEqual([event.type, "agent.session.idle"]);
        expect(onFirstEvent).toHaveBeenCalledOnce();
        expect(inputTypes).toEqual(["agent.session.input.message"]);
      } finally {
        read = savedStateResponse;
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  it.each([
    ["turn", "joined input"],
    ["turn", "successor input"],
    ["turn", "successor status"],
    ["item", "joined input"],
    ["item", "turn"],
    ["item", "session"],
  ] as const)("recognizes progress during a blocked %s lookup: %s", async (source, later) => {
    const current = createTurn({ status: "in_progress", completed_at: null });
    const successor = later === "successor input" || later === "successor status";
    const joined = successor
      ? createTurn({ id: "joined", status: "in_progress", completed_at: null })
      : current;
    const priorTurns = source === "turn" ? [] : [createTurn({ id: "previous" })];
    savedTurns =
      source === "turn" || later === "joined input" ? [...priorTurns, joined] : priorTurns;
    const input = createInput("current-input", current.id);
    const { session, result, receipt, onFirstEvent, observed } = await startPendingMessage();
    const checking = deferred<AbortSignal>();
    try {
      read = (url, signal) => {
        if (new URL(url).pathname.endsWith("/items") && signal) {
          checking.resolve(signal);
          return new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("Lookup cancelled")), {
              once: true,
            });
          });
        }
        return savedStateResponse(url);
      };
      const activity = { type: "agent.session.turn.in_progress", turn_id: current.id };
      void stream.send(
        source === "turn"
          ? { ...activity, turn_id: joined.id }
          : {
              type: "agent.session.turn.item.added",
              item: { ...input, turn_id: undefined },
            },
      );
      await flushEvents();
      expect(onFirstEvent).not.toHaveBeenCalled();
      const lookup = await checking.promise;
      if (successor) {
        priorTurns.push(createTurn({ id: joined.id }));
      }
      savedTurns = [...priorTurns, current];
      void stream.send(
        {
          "joined input": { type: "agent.session.turn.item.added", item: input },
          "successor input": { type: "agent.session.turn.item.added", item: input },
          "successor status": activity,
          turn: activity,
          session: { type: "agent.session.in_progress" },
        }[later],
      );
      await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
      expect(lookup.aborted).toBe(true);
      expect(observed).toEqual([]);
      read = savedStateResponse;
      savedTurns = [...priorTurns, createTurn()];
      savedItems = [input];
      savedSession = createHostedSession("idle");
      receipt.resolve(Response.json({}));
      if (later !== "joined input") {
        void stream.send({ type: "agent.session.idle" });
      }
      await expect(result).resolves.toMatchObject({ turn: { id: current.id } });
      expect(onFirstEvent).toHaveBeenCalledOnce();
      expect(inputTypes).toEqual(["agent.session.input.message"]);
    } finally {
      read = savedStateResponse;
      receipt.resolve(Response.json({}));
      await abortSession(session, result);
    }
  });

  it.each(["tagged progress", "action request"])(
    "observes %s while a submission receipt is pending without publishing it",
    async (mode) => {
      const previous = createTurn({ id: "previous" });
      const current = createTurn({ status: "in_progress", completed_at: null });
      savedTurns = mode === "tagged progress" ? [previous, current] : [previous];
      const posted = deferred<void>();
      const receipt = deferred<Response>();
      const checking = deferred<AbortSignal>();
      post = (type) => {
        if (type === "agent.session.input.message") {
          posted.resolve();
          return receipt.promise;
        }
        return Response.json({});
      };
      const onFirstEvent = vi.fn();
      const onEvent = vi.fn();
      const { session, result } = startSession(createSession({ onFirstEvent }, onEvent));
      try {
        await posted.promise;
        savedTurns = [previous, current];
        let lookup: AbortSignal | undefined;
        if (mode === "tagged progress") {
          read = (url, signal) => {
            if (new URL(url).pathname.endsWith("/items") && signal) {
              checking.resolve(signal);
              return new Promise<never>((_, reject) => {
                signal.addEventListener("abort", () => reject(new Error("Lookup cancelled")), {
                  once: true,
                });
              });
            }
            return savedStateResponse(url);
          };
          void stream.send({ type: "agent.session.in_progress" });
          lookup = await checking.promise;
          void stream.send({
            type: "agent.session.turn.item.added",
            item: createInput("current-input", current.id),
          });
        } else {
          void stream.send({ type: "agent.session.requires_action" });
        }
        await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
        expect(onEvent).not.toHaveBeenCalled();
        if (lookup) {
          expect(lookup.aborted).toBe(true);
        }
        read = savedStateResponse;
        completeSavedState();
        savedTurns.unshift(previous);
        receipt.resolve(Response.json({}));
        await submitted.promise;
        void stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: current.id } });
        expect(onFirstEvent).toHaveBeenCalledOnce();
        expect(inputTypes).toEqual(["agent.session.input.message"]);
      } finally {
        read = savedStateResponse;
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  it.each(["later status", "blocked turn lookup"])(
    "recognizes new input during a pending activity check with a %s",
    async (mode) => {
      const previous = createTurn({ id: "prior" });
      savedTurns = [previous];
      const posted = deferred<void>();
      const receipt = deferred<Response>();
      post = (type) => {
        if (type === "agent.session.input.message") {
          posted.resolve();
          return receipt.promise;
        }
        return Response.json({});
      };
      const started = deferred<void>();
      const release = deferred<void>();
      const blocked = deferred<void>();
      const resume = deferred<void>();
      const onFirstEvent = vi.fn();
      const onEvent = vi.fn();
      const { session, result } = startSession(createSession({ onFirstEvent }, onEvent));
      try {
        await posted.promise;
        let checks = 0;
        read = async (url) => {
          const reply = savedStateResponse(url);
          if (new URL(url).pathname.endsWith("/turns")) {
            if (++checks === 1) {
              started.resolve();
              await release.promise;
            } else if (mode === "blocked turn lookup") {
              blocked.resolve();
              await resume.promise;
            }
          }
          return reply;
        };
        const turn = createTurn({ status: "in_progress", completed_at: null });
        if (mode === "blocked turn lookup") {
          savedTurns.push(turn);
        }
        void stream.send({ type: "agent.session.requires_action" });
        await started.promise;
        if (mode === "later status") {
          savedTurns.push(turn);
          void stream.send({ type: "agent.session.in_progress" });
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        } else {
          void stream.send({ type: "agent.session.turn.in_progress", turn_id: turn.id });
          await blocked.promise;
        }
        release.resolve();
        await vi.waitFor(() => expect(onFirstEvent).toHaveBeenCalledOnce());
        expect(checks).toBe(2);
        expect(onEvent).not.toHaveBeenCalled();
        read = savedStateResponse;
        completeSavedState();
        savedTurns.unshift(previous);
        resume.resolve();
        receipt.resolve(Response.json({}));
        await submitted.promise;
        void stream.send({ type: "agent.session.idle" });
        await expect(result).resolves.toMatchObject({ turn: { id: turn.id } });
        expect(onFirstEvent).toHaveBeenCalledOnce();
        expect(inputTypes).toEqual(["agent.session.input.message"]);
      } finally {
        read = savedStateResponse;
        release.resolve();
        resume.resolve();
        receipt.resolve(Response.json({}));
        await abortSession(session, result);
      }
    },
  );

  it("preserves a pending message acknowledgement before cancellation and waits for native idle", async () => {
    const messageRequested = deferred<void>();
    const messageAcknowledgement = deferred<Response>();
    const idleRequested = deferred<void>();
    const idleReceipt = deferred<Response>();
    let messageSignal: AbortSignal | undefined;
    post = (inputType, request) => {
      if (inputType === "agent.session.input.message") {
        messageSignal = request.signal;
        messageRequested.resolve();
        return messageAcknowledgement.promise;
      }
      return Response.json({});
    };
    read = (url) => {
      if (new URL(url).pathname !== "/v1/agents/sessions/session-fixture") {
        return savedStateResponse(url);
      }
      if (!inputTypes.includes("agent.session.input.cancel")) {
        throw new Error("Expected native cancellation before the idle request");
      }
      idleRequested.resolve();
      return idleReceipt.promise;
    };
    const { session, result: run } = startSession();
    await messageRequested.promise;
    const queuedSteer = session.queueMessage("Queued steering fixture");
    void queuedSteer.catch(() => {});
    const interruption = new Error("Host interruption");
    controller.abort(interruption);
    let closeSettled = false;
    const closing = session.close().then(() => {
      closeSettled = true;
    });

    expect(messageSignal?.aborted).toBe(false);
    expect(inputTypes).toEqual(["agent.session.input.message"]);
    expect(closeSettled).toBe(false);

    messageAcknowledgement.resolve(Response.json({}));
    await expect(queuedSteer).rejects.toThrow("Agents API turn settled before input was submitted");
    await idleRequested.promise;
    expect(inputTypes).toEqual(["agent.session.input.message", "agent.session.input.cancel"]);
    expect(closeSettled).toBe(false);
    idleReceipt.resolve(Response.json(createHostedSession("idle")));

    await closing;
    await expect(run).rejects.toBe(interruption);
  });

  it("admits no native work when cancellation precedes the queued message POST", async () => {
    const session = createSession();
    const queued = session.queueMessage("Fixture prompt");
    controller.abort(new Error("Host interruption"));

    await expect(queued).rejects.toThrow("Agents API turn settled before input was submitted");
    await session.close();
    expect(session.wasSubmitted()).toBe(false);
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });
});

function runSession(session: ReturnType<typeof createSession>, prompt = "Fixture prompt") {
  return session.run(
    prompt,
    async () => {},
    () => submitted.resolve(),
  );
}

function startSession(session = createSession(), prompt = "Fixture prompt") {
  const result = runSession(session, prompt);
  void result.catch(() => {});
  return { session, result };
}

function completeSavedState() {
  savedSession = { ...savedSession, status: "idle" };
  savedTurns = [createTurn()];
  savedItems = [createSavedMessage("input-fixture", "user", "Fixture prompt")];
}

async function abortSession(session: ReturnType<typeof createSession>, result: Promise<unknown>) {
  savedSession = { ...savedSession, status: "idle" };
  controller.abort();
  await result.catch(() => {});
  await session.close();
}

function createSession(
  lifecycle: Omit<
    Parameters<typeof createAgentsApiSession>[0],
    "client" | "cleanupClient" | "sessionId" | "signal" | "assertCurrent" | "onEvent"
  > = {},
  onEvent: Parameters<typeof createAgentsApiSession>[0]["onEvent"] = (event) =>
    stream.observe(event),
) {
  return createAgentsApiSession({
    client: new AgentsApiClient("fixture-not-a-real-api-key", () => {}),
    cleanupClient: new AgentsApiClient("fixture-not-a-real-api-key", () => {}),
    sessionId: "session-fixture",
    signal: controller.signal,
    assertCurrent: () => {},
    onEvent,
    ...lifecycle,
  });
}

function savedStateResponse(url: string) {
  const parsed = new URL(url);
  switch (parsed.pathname) {
    case "/v1/agents/sessions/session-fixture/turns": {
      let page = parsed.searchParams.get("order") === "desc" ? savedTurns.toReversed() : savedTurns;
      const after = parsed.searchParams.get("after");
      if (after) {
        page = page.slice(page.findIndex((turn) => turn.id === after) + 1);
      }
      const limit = Number(parsed.searchParams.get("limit"));
      return Response.json({ data: limit > 0 ? page.slice(0, limit) : page, has_more: false });
    }
    case "/v1/agents/sessions/session-fixture/items":
      return Response.json({ data: savedItems, has_more: false });
    case "/v1/agents/sessions/session-fixture":
      return Response.json(savedSession);
    default:
      throw new Error(`Unexpected native session request: ${url}`);
  }
}

function createInput(id: string, turn_id: string) {
  return { ...createSavedMessage(id, "user", ""), turn_id };
}

function createSavedMessage(id: string, role: "user" | "assistant", text: string): AgentsApiItem {
  return {
    id,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    phase: role === "user" ? null : "final_answer",
    role,
    status: "completed",
    turn_id: "turn-fixture",
    type: "message",
  } satisfies AgentSessionMessage;
}

function createEventStream() {
  const encoder = new TextEncoder();
  const waiters = new Map<string, Array<() => void>>();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let detachAbort = () => {};
  let subscription: ReturnType<typeof deferred<void>> | undefined;
  return {
    nextSubscription() {
      subscription = deferred<void>();
      return subscription.promise;
    },
    disconnect() {
      detachAbort();
      streamController?.close();
    },
    response(signal?: AbortSignal) {
      const body = new ReadableStream<Uint8Array>({
        start(readerController) {
          streamController = readerController;
          subscription?.resolve();
          const abort = () => readerController.error(signal?.reason);
          signal?.addEventListener("abort", abort, { once: true });
          detachAbort = () => signal?.removeEventListener("abort", abort);
        },
        cancel() {
          detachAbort();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    },
    send(event: { type: string; [key: string]: unknown }) {
      const observed = deferred<void>();
      const callbacks = waiters.get(event.type) ?? [];
      callbacks.push(() => observed.resolve());
      waiters.set(event.type, callbacks);
      if (!streamController) {
        throw new Error("Expected an open native event stream");
      }
      streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      return observed.promise;
    },
    observe(event: AgentsApiEvent) {
      waiters.get(event.type)?.shift()?.();
    },
  };
}

type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];

it("shows the agent environment only when its connection is lost or restored", async () => {
  const { projection, events } = createProjection();
  for (const status of ["pending", "ready", "connected", "disconnected", "connected", "failed"]) {
    await projection.observe({ type: `agent.session.environment.${status}` });
  }
  expect(events.map(({ data }) => data.title)).toEqual([
    "Agent environment disconnected",
    "Agent environment connected",
    "Agent environment failed",
  ]);
});

it.each(["added", "done"])("projects commentary discovered at %s once", async (knownAt) => {
  const { projection, events } = createProjection();
  const item: AgentsApiItem = {
    ...createSavedMessage("commentary-fixture", "assistant", ""),
    phase: knownAt === "added" ? "commentary" : null,
    status: "in_progress",
  };
  const text = "Checking the command.\n\n    pwd";

  await projection.observe({ type: "agent.session.turn.item.added", item });
  await projection.observe({
    type: "agent.session.turn.output_text.delta",
    item_id: item.id,
    turn_id: "turn-fixture",
    content_index: 0,
    delta: text,
  });
  const completed = {
    type: "agent.session.turn.item.done",
    item: {
      ...item,
      phase: "commentary",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  } satisfies AgentsApiEvent;
  await projection.observe(completed);
  await projection.observe(completed);

  const itemId = "agentsapi:session-fixture:turn-fixture:commentary-fixture";
  const preamble = {
    itemId,
    kind: "preamble",
    title: "Preamble",
    progressText: text,
    source: "agentsapi",
  };
  const itemEvent = (phase: string) => ({ stream: "item", data: { ...preamble, phase } });
  const assistant = (outputText: string, id = itemId) => ({
    stream: "assistant",
    data: { itemId: id, text: outputText, delta: "", replace: true, replaceable: true },
  });
  expect(events).toEqual([
    ...(knownAt === "added"
      ? [itemEvent("update")]
      : [
          assistant(text),
          { stream: "assistant", data: { itemId, text: "", delta: "", replace: true } },
        ]),
    itemEvent("end"),
  ]);

  await projection.observe({
    ...completed,
    item: {
      ...completed.item,
      id: "final-fixture",
      phase: "final_answer",
      content: [{ type: "output_text", text: "Done." }],
    },
  });
  expect(events.at(-1)).toEqual(
    assistant("Done.", "agentsapi:session-fixture:turn-fixture:final-fixture"),
  );
});
it("replaces matching canonical usage while retaining omitted turns without counting them twice", async () => {
  const { projection } = createProjection();
  for (const [id, usage] of [
    ["turn-a", makeUsage(100, 20, 5, 1)],
    ["turn-b", makeUsage(50, 10, 3, 2)],
  ] as const) {
    await projection.observe({
      type: "agent.session.turn.completed",
      turn: { id, subagent_id: null, usage },
    });
  }
  const canonicalTurn = createTurn({ id: "turn-a", usage: makeUsage(120, 30, 6, 2) });

  const totals = { input: 130, output: 9, cacheRead: 40 };
  for (let pass = 0; pass < 2; pass++) {
    projection.recordUsage(usageModel, [canonicalTurn, canonicalTurn]);
    expect(projection.takeUsage()).toMatchObject({
      ...totals,
      reasoningTokens: 4,
      total: 179,
      contextUsage: { state: "unavailable" },
    });
    expect(projection.reply.assistantUsage).toMatchObject({ ...totals, totalTokens: 179 });
  }
});

it.each([undefined, 0] as const)(
  "preserves cache coverage before and after reconciliation for streamed reads of %s",
  async (cached) => {
    const { projection } = createProjection();
    const second =
      cached === undefined
        ? { input_tokens: 50, output_tokens: 3, total_tokens: 53 }
        : makeUsage(50, cached, 3, 1);
    for (const [id, usage] of [
      ["turn-a", makeUsage(100, 20, 5, 1)],
      ["turn-b", second],
      ["turn-b", second],
    ] as const) {
      await projection.observe({
        type: "agent.session.turn.completed",
        turn: { id, subagent_id: null, usage },
      });
    }
    const streamed = projection.takeUsage();
    const turn = createTurn({ id: "turn-a", usage: makeUsage(120, 30, 6, 2) });
    projection.recordUsage(usageModel, [turn, turn]);
    expect(streamed).toMatchObject({ input: 130, output: 8, cacheRead: 20, total: 158 });
    const canonical = projection.takeUsage();
    expect(canonical).toMatchObject({ input: 140, output: 9, cacheRead: 30, total: 179 });
    expect(projection.reply.assistantUsage).toMatchObject({
      input: 140,
      output: 9,
      cacheRead: 30,
      totalTokens: 179,
    });
    for (const usage of [streamed, canonical, projection.reply.assistantUsage]) {
      expect(usage?.cacheUnmeasuredInput).toBe(cached === undefined ? 50 : undefined);
      expect(usage?.cacheTelemetry?.state).toBe(cached === undefined ? "unavailable" : undefined);
    }
  },
);

it("distinguishes missing cache details on every turn from zero prompt calls", async () => {
  const { projection } = createProjection();
  for (const input of [100, 0]) {
    await projection.observe({
      type: "agent.session.turn.completed",
      turn: {
        id: "turn-" + input,
        subagent_id: null,
        usage: { input_tokens: input, output_tokens: 2 },
      },
    });
  }
  projection.recordUsage(usageModel, []);
  expect(projection.takeUsage()).toMatchObject({
    input: 100,
    output: 4,
    total: 104,
    cacheTelemetry: { state: "unavailable" },
  });
  expect(projection.reply.assistantUsage.cacheTelemetry?.state).toBe("unavailable");
  projection.recordUsage(usageModel, [
    createTurn({ id: "turn-100", usage: makeUsage(100, 25, 2, 1) }),
  ]);
  expect(projection.takeUsage()).toMatchObject({ input: 75, cacheRead: 25, output: 4, total: 104 });
  expect(projection.takeUsage().cacheTelemetry).toBeUndefined();
});

it("keeps a reported zero when a repeated saved turn has no counters", () => {
  const { projection } = createProjection();
  const zero = createTurn({ id: "a", usage: makeUsage(0, 0, 0, 0) });
  projection.recordUsage(usageModel, [zero, createTurn({ id: "a" })]);
  expect(projection.takeUsage()).toMatchObject({
    input: 0,
    output: 0,
    cacheRead: 0,
    total: 0,
    usageReport: { state: "available" },
  });
  expect(projection.reply.assistantUsage).toMatchObject({
    totalTokens: 0,
    usageReport: { state: "available" },
  });
});
it("counts a turn that is measured later without repeating the turn before it", () => {
  const countedTurns = new Set<string>();
  const first = createTurn({ id: "a", usage: makeUsage(1, 0, 1, 0) });
  const attempt = (last: Parameters<typeof createTurn>[0]) => {
    const { projection } = createProjection();
    projection.recordUsage(usageModel, [first, createTurn(last)]);
    return projection.takeUsage(countedTurns);
  };
  expect(attempt({ id: "b" })).toMatchObject({ total: 2 });
  expect(attempt({ id: "b", usage: makeUsage(2, 0, 1, 0) })).toMatchObject({ total: 3 });
  expect(attempt({ id: "b", usage: makeUsage(2, 0, 1, 0) })).toEqual({});
});

it("leaves missing turn usage unavailable after restart", () => {
  const { projection } = createProjection();
  projection.recordUsage(usageModel, [createTurn({ id: "a" })]);
  expect(projection.takeUsage().total).toBeUndefined();
  for (const usage of [projection.takeUsage(), projection.reply.assistantUsage]) {
    expect(usage).toMatchObject({
      usageReport: { state: "unavailable" },
      contextUsage: { state: "unavailable" },
    });
  }
});

function createProjection() {
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => void events.push(event);
  const params = createAttemptParams();
  const projection = new AgentsApiMessageProjection(
    params,
    {
      append: async (messages) =>
        messages.map((message) => ({ message, messageId: "saved", appended: true })),
      user: async () => {},
    },
    "session-fixture",
    emit,
    () => {},
  );
  return { projection, events };
}

const usageModel = createModel({ id: "model-fixture", reasoning: true });

function makeUsage(input: number, cached: number, output: number, reasoning: number) {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}
