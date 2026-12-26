import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  raceWithTimeoutResult,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { createSessionMaintenanceOwner } from "../../agents/session-maintenance/coordinator.js";
import * as diagnosticsTimeline from "../../infra/diagnostics-timeline.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { listActiveSessionRunKeys } from "../../sessions/session-controller.queries.js";
import * as controllerWait from "../../sessions/session-controller.wait.js";
import { createCommandTurnContext } from "../command-turn-context.js";
import { markCommandReplyForDelivery } from "../reply-payload.js";
import type { MsgContext } from "../templating.js";
import {
  createDispatcher,
  setDiscordTestRegistry,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  createReplyOperation,
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
  getSessionControllerOperation,
  isSessionRunActiveForKey,
} from "./dispatch-from-config.test-support.js";
import type { DispatchFromConfigParams } from "./dispatch-from-config.types.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { buildTestCtx } from "./test-ctx.js";

type Resolver = NonNullable<DispatchFromConfigParams["replyResolver"]>;
beforeAll(globalBeforeAll0);
beforeEach(() => {
  describe0BeforeEach0();
  setDiscordTestRegistry();
  setNoAbort();
});
afterEach(() => vi.restoreAllMocks());

function commandFixture(source: "text" | "native", target: boolean) {
  const key = target
    ? "agent:main:telegram:group:status-target"
    : "agent:main:command-reply-active";
  const sourceKey = target ? "agent:main:telegram:slash:user-auth" : key;
  const pending: ReturnType<typeof dispatchReplyFromConfig>[] = [];
  const start = (
    body: string,
    replyResolver: Resolver,
    overrides: Partial<MsgContext> = {},
    replyOptions?: DispatchFromConfigParams["replyOptions"],
  ) => {
    const dispatcher = createDispatcher();
    const authorized = overrides.CommandAuthorized ?? true;
    const ctx = buildTestCtx({
      CommandSource: source,
      CommandAuthorized: authorized,
      CommandTurn: createCommandTurnContext(source, {
        authorized,
        commandName: body.slice(1).split(" ")[0],
        body,
      }),
      Body: body,
      RawBody: body,
      CommandBody: body,
      BodyForAgent: body,
      SessionKey: sourceKey,
      ...(target
        ? { Provider: "telegram", Surface: "telegram", CommandTargetSessionKey: key }
        : {}),
      ...overrides,
    });
    const work = dispatchReplyFromConfig({
      ctx,
      dispatcher,
      replyResolver,
      replyOptions,
      cfg: { diagnostics: { enabled: true }, session: { sendPolicy: { default: "allow" } } },
    });
    pending.push(work);
    return { work, dispatcher };
  };
  return {
    key,
    sourceKey,
    start,
    close: async () => {
      await Promise.all(pending);
      expect(listActiveSessionRunKeys()).toEqual([]);
    },
  };
}

async function withActive(
  source: "text" | "native",
  target: boolean,
  run: (
    fixture: ReturnType<typeof commandFixture> & {
      operation: ReturnType<typeof createReplyOperation>;
    },
  ) => Promise<void>,
) {
  const fixture = commandFixture(source, target);
  const operation = createReplyOperation({
    sessionKey: fixture.key,
    sessionId: target ? "status-target-active-session" : "active-session",
    resetTriggered: false,
  });
  operation.setPhase("running");
  onTestFinished(() => operation.complete());
  try {
    await run({ ...fixture, operation });
  } finally {
    operation.complete();
    await fixture.close();
  }
}

it("returns a pending cost command to ingress on restart", async () => {
  const { start } = commandFixture("text", false);
  const controller = new AbortController();
  const reason = createAgentRunRestartAbortError();
  const { work, dispatcher } = start(
    "/usage cost",
    async () => {
      controller.abort(reason);
      return undefined;
    },
    {},
    { abortSignal: controller.signal },
  );
  await expect(work).rejects.toBe(reason);
  expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
});

it.each([
  ["text", "/status", true, false],
  ["native", "/status", true, false],
  ["native", "/status", true, true],
  ["native", "/compact", true, false],
  ["native", "/help", false, false],
] as const)("admits %s %s (authorized=%s, target=%s)", async (source, body, authorized, target) => {
  await withActive(source, target, async ({ key, sourceKey, operation, start }) => {
    const waiting = createDeferred();
    const wait = controllerWait.waitForSessionRunIdle;
    vi.spyOn(controllerWait, "waitForSessionRunIdle").mockImplementation((sessionKey, ...args) => {
      if (sessionKey === key) {
        waiting.resolve();
      }
      return wait(sessionKey, ...args);
    });
    const acknowledgement = {
      text: target ? "🧠 Model: mock | ⚙️ Status: ok" : "Command completed.",
    };
    const resolver: Resolver = async (_ctx, options) => {
      const binding = readReplySourceInput(options);
      if (target) {
        expect(binding?.mailbox.owner.aliases.has(sourceKey)).toBe(true);
      }
      if (target || body !== "/status") {
        expect(options?.replyOperation).toBeUndefined();
        expect(binding?.claim).toBeUndefined();
      }
      return target ? acknowledgement : markCommandReplyForDelivery(acknowledgement);
    };
    const { work, dispatcher } = start(body, resolver, { CommandAuthorized: authorized });
    expect(await Promise.race([work, waiting.promise])).toMatchObject({ queuedFinal: true });
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(acknowledgement);
    expect(getSessionControllerOperation(key)).toBe(operation);
    expect(operation.result).toBeNull();
  });
});

it.each([
  ["/bash echo unsafe", true],
  ["/reset", false],
] as const)("blocks %s behind active admission (authorized=%s)", async (body, authorized) => {
  const resolver = vi.fn(async () =>
    markCommandReplyForDelivery({ text: "Shell command completed." }),
  );
  await withActive("text", false, async ({ start }) => {
    const abort = new AbortController();
    const { work } = start(
      body,
      resolver,
      { CommandAuthorized: authorized },
      { abortSignal: abort.signal },
    );
    try {
      await expect(
        raceWithTimeoutResult(
          work.then(() => "settled" as const),
          100,
          "pending" as const,
        ),
      ).resolves.toBe("pending");
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      abort.abort();
    }
  });
  expect(resolver).not.toHaveBeenCalled();
});

it.for<{
  turn: string;
  body: string;
  replyOptions?: DispatchFromConfigParams["replyOptions"];
  alias?: string;
  cancels: boolean;
}>([
  { turn: "a text command", body: "/verbose off", cancels: true },
  {
    turn: "a message under a transport alias of the session",
    body: "Use the corrected approach",
    replyOptions: { turnAdoptionLifecycle: { onAdopted() {} } },
    alias: "main",
    cancels: true,
  },
  {
    turn: "a session event",
    body: "Background work finished",
    replyOptions: { internalEventExecution: { onStarted() {}, onTerminal() {} } },
    cancels: false,
  },
])(
  "optional maintenance holding the session yields to $turn: $cancels",
  async ({ body, replyOptions, alias, cancels }, { signal }) => {
    const { key: fixtureKey, start, close } = commandFixture("text", false);
    const key = alias ? "agent:main:main" : fixtureKey;
    const teardown = new AbortController();
    const owner = createSessionMaintenanceOwner({
      sessionKey: key,
      preemptible: true,
      abortSignal: teardown.signal,
    });
    const holding = createDeferred();
    const maintenance = owner.track(
      owner.run({
        admit: (run) =>
          withSessionTurn(
            {
              sessionKey: key,
              sessionId: "maintenance-session",
              abortSignal: owner.signal,
              projectSessionActive: false,
            },
            () =>
              run(async () => {
                holding.resolve();
                await new Promise<void>((resolve) => {
                  owner.signal.addEventListener("abort", () => resolve(), { once: true });
                });
              }),
          ),
      }),
    );
    const reply = { text: "Done." };
    const resolver = vi.fn<Resolver>(async () =>
      body.startsWith("/") ? markCommandReplyForDelivery(reply) : reply,
    );
    const mailboxWait = createDeferred();
    const observePhases = diagnosticsTimeline.observeDiagnosticsTimelinePhases;
    vi.spyOn(diagnosticsTimeline, "observeDiagnosticsTimelinePhases").mockImplementation(
      (phase) => {
        if (phase === "reply.admission.mailbox_wait") {
          mailboxWait.resolve();
        }
        return observePhases(phase);
      },
    );
    try {
      await withinTest(holding.promise, signal);
      const { work } = start(
        body,
        resolver,
        {
          ...(body.startsWith("/") ? {} : { CommandSource: undefined, CommandTurn: undefined }),
          ...(alias ? { SessionKey: alias } : {}),
        },
        replyOptions,
      );
      if (cancels) {
        await withinTest(work, signal);
      } else {
        await withinTest(
          awaitGateBeforeSettlement(
            mailboxWait.promise,
            work,
            "the turn ran past the maintenance turn",
          ),
          signal,
        );
      }
      expect({ replies: resolver.mock.calls.length, cancelled: owner.signal.aborted }).toEqual({
        replies: cancels ? 1 : 0,
        cancelled: cancels,
      });
    } finally {
      teardown.abort();
      await maintenance.catch(() => {});
      await close();
    }
  },
);

it.each(["/login cancel", "/reset", "/new continue"])(
  "admits %s past a command ticket while executable commands wait",
  async (body) => {
    const { key, start, close } = commandFixture("text", false);
    const release = createDeferred();
    const loginStarted = createTestCheckpoint();
    const controlStarted = createTestCheckpoint();
    const shellEntered = vi.fn();
    const dispatch = (command: string, resolver: Resolver) =>
      start(command, resolver, {
        Provider: "discord",
        Surface: "discord",
        MessageSid: command,
      }).work;
    const login = dispatch("/login openrouter", async () => {
      loginStarted.resolve();
      await release.promise;
      return markCommandReplyForDelivery({ text: "Login ended." });
    });
    try {
      await loginStarted.waitBefore(login, "login settled before its resolver");
      void dispatch("/bash echo ready", async () => {
        shellEntered();
        return markCommandReplyForDelivery({ text: "Shell command completed." });
      });
      const control = dispatch(body, async () => {
        controlStarted.resolve();
        return markCommandReplyForDelivery({ text: "Control command completed." });
      });
      await controlStarted.waitBefore(control, "control settled before its resolver");
      expect(shellEntered).not.toHaveBeenCalled();
      expect(isSessionRunActiveForKey(key)).toBe(true);
    } finally {
      release.resolve();
      await close();
    }
    expect(shellEntered).toHaveBeenCalledOnce();
  },
);

it("lets text /steer reach queue policy beside its active turn", async ({ signal }) => {
  await withActive("text", false, async ({ key, operation, start }) => {
    const reached = createDeferred<boolean>();
    start("/steer use the corrected approach", async () => {
      reached.resolve(operation.result === null);
      return undefined;
    });
    expect(await withinTest(reached.promise, signal)).toBe(true);
    expect(getSessionControllerOperation(key)).toBe(operation);
  });
});

it("delivers directive output without claiming the active turn", async () => {
  await withActive("text", false, async ({ key, operation, start }) => {
    const block = { text: "Thinking level set to high.", isStatusNotice: true };
    const final = { text: "The calculation is complete." };
    const { work, dispatcher } = start("/think high", async (_ctx, options) => {
      await options?.onBlockReply?.(block);
      return final;
    });
    await vi.waitFor(() => expect(dispatcher.sendBlockReply).toHaveBeenCalledWith(block));
    await expect(work).resolves.toMatchObject({ queuedFinal: true });
    expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith(final);
    expect(getSessionControllerOperation(key)).toBe(operation);
    expect(operation.result).toBeNull();
  });
});
