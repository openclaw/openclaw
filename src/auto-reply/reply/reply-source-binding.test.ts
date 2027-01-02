import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  GatewayOperatorAccessUnavailableError,
  isPendingChatRecovery,
} from "../../infra/operator-authority-error.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
  tryClaimSessionControllerTask,
  updateSessionControllerSourcePolicy,
  getExistingSessionControllerMailbox,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import {
  withAgentDatabasePreparationContext,
  withAgentInputRecovery,
} from "../../state/agent-database-preparation-context.js";
import { createAgentDatabaseStartupObservation } from "../../state/agent-database-startup-observation.js";
import type { TurnAdoptionLifecycle } from "../get-reply-options.types.js";
import { prepareInternalGetReplyOptions } from "./get-reply.types.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import {
  bindReplySourceInput,
  bindReplySourceToFollowup,
  prepareReplySourceInput,
  readReplySourceInput,
  retireUnadoptedReplySource,
  retargetReplySourceForExecution,
} from "./reply-source-binding.js";

afterEach(() => testing.resetSessionControllerForTest());

const key = "agent:main:source-binding";
const target = captureSessionTarget({ storeScope: "/test/source.sqlite", sessionKey: key });
function reserve() {
  return reserveSessionControllerSource(key, { target, policy: { mode: "followup" } });
}
function prepare(
  ctx: string | Parameters<typeof prepareReplySourceInput>[0] = key,
  options?: Parameters<typeof prepareReplySourceInput>[2],
  store = target.storeScope,
) {
  return prepareReplySourceInput(
    typeof ctx === "string" ? { SessionKey: ctx } : ctx,
    { session: { store } },
    options,
  );
}

const nativeContext = (commandTarget: string, sessionKey = key) => ({
  SessionKey: sessionKey,
  CommandSource: "native" as const,
  CommandTargetSessionKey: commandTarget,
});

it("lets restart recovery claim its session before a fresh input reserves FIFO custody", async () => {
  const ready = createDeferred();
  const owner = createAgentDatabaseStartupObservation(new Map(), new AbortController().signal);
  owner.registerInputRecovery("main", {
    sessions: new Map([[key, ready.promise]]),
    completion: ready.promise,
  });
  await withAgentDatabasePreparationContext(
    () => owner,
    async () => {
      const fresh = prepareReplySourceInput({ SessionKey: key }, {}, undefined);
      const recovery = await withAgentInputRecovery(owner, "main", () =>
        prepareReplySourceInput({ SessionKey: key }, {}, undefined),
      );
      const claim = tryClaimSessionControllerTask(recovery.input!);
      try {
        expect(claim).toBeDefined();
      } finally {
        if (claim) {
          releaseSessionControllerClaim(claim);
        }
        retireUnadoptedReplySource(recovery.input);
        ready.resolve();
        retireUnadoptedReplySource((await fresh).input);
      }
    },
  );
});

it("keeps a channel message waiting while a turn waits for access after a restart", async () => {
  const owner = createAgentDatabaseStartupObservation(new Map(), new AbortController().signal);
  const settled = createDeferred();
  const resume = Object.assign(
    vi.fn(() => Promise.reject(new GatewayOperatorAccessUnavailableError())),
    { settled: settled.promise },
  );
  const deferred = new Map([[key, resume]]);
  owner.registerInputRecovery("main", {
    sessions: new Map([[key, Promise.resolve()]]),
    completion: new Promise(() => {}),
    deferred,
  });
  await withAgentDatabasePreparationContext(
    () => owner,
    async () => {
      const passed = vi.fn();
      const message = prepare({ SessionKey: key, Provider: "telegram", Body: "Hello" }).then(
        ({ input }) => {
          passed();
          retireUnadoptedReplySource(input);
        },
      );
      await vi.waitFor(() => expect(resume).toHaveBeenCalled());
      expect(passed).not.toHaveBeenCalled();
      deferred.delete(key);
      settled.resolve();
      await message;
      expect(passed).toHaveBeenCalledOnce();
    },
  );
});

it("reports a saved follow-up that waits for access as a general access error once its turn has resumed", async () => {
  const owner = createAgentDatabaseStartupObservation(new Map(), new AbortController().signal);
  const unavailable = new GatewayOperatorAccessUnavailableError();
  const deferred = new Map<string, (() => Promise<void>) & { settled?: Promise<void> }>();
  const replayFollowup = () => Promise.reject(unavailable);
  const resumeTurn = Object.assign(
    async () => {
      deferred.set(key, replayFollowup);
      await replayFollowup();
    },
    { settled: Promise.resolve() },
  );
  deferred.set(key, resumeTurn);
  owner.registerInputRecovery("main", {
    sessions: new Map([[key, Promise.resolve()]]),
    completion: new Promise(() => {}),
    deferred,
  });
  await expect(
    owner.waitForAgentPreparation("main", { forInput: true, sessionKey: key }),
  ).rejects.toBe(unavailable);
  expect(isPendingChatRecovery(unavailable)).toBe(false);
});

it("marks who wrote an input, whether or not its place was reserved first", async () => {
  const person = { SessionKey: key, Provider: "telegram", SenderId: "42" };
  const fresh = await prepare(person);
  const reserved = reserve();
  const adopted = await prepare(person, bindReplySourceInput({}, reserved));
  const relayed = await prepare({
    ...person,
    InputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
  });
  const followup = await prepare({
    ...person,
    CommandTurn: {
      kind: "text-slash",
      source: "text",
      authorized: true,
      commandName: "followup",
      body: "/followup check the result",
    },
  });
  expect(fresh.input?.fromPerson).toBe(true);
  expect(adopted.input).toBe(reserved);
  expect(reserved.fromPerson).toBe(true);
  expect(relayed.input?.fromPerson).toBe(false);
  expect(followup.input?.fromPerson).toBe(false);
});

it("runs a group chat's messages in the order sent, before a waiting result", async () => {
  const active = createReplyOperation({
    sessionKey: key,
    sessionId: "running-turn",
    resetTriggered: false,
  });
  const group = { SessionKey: key, Provider: "telegram", ChatType: "group" };
  const order: string[] = [];
  const pending: Promise<void>[] = [];
  for (const [name, ctx] of [
    ["result", { ...group, InputProvenance: { kind: "inter_session", sourceTool: "exec" } }],
    ["ana one", { ...group, SenderId: "1" }],
    ["ben", { ...group, SenderId: "2" }],
    ["bot", { ...group, SenderId: "3", SenderIsBot: true }],
    ["ana two", { ...group, SenderId: "1" }],
  ] as const) {
    const input = (await prepare(ctx)).input!;
    pending.push(
      claimSessionControllerTask(input, () => order.push(name)).then(async (claim) => {
        retireSessionControllerInput(input);
        releaseSessionControllerClaim(claim);
        await claim.settlement.promise;
      }),
    );
  }
  active.complete();
  await Promise.all(pending);
  expect(order).toEqual(["ana one", "ben", "ana two", "result", "bot"]);
});

it("carries the Gateway source through lifecycle/options spreads to the actual followup", async () => {
  const input = reserve();
  const lifecycle: TurnAdoptionLifecycle = bindReplySourceInput({ onAdopted() {} }, input);
  const options = prepareInternalGetReplyOptions({
    turnAdoptionLifecycle: { ...lifecycle, onAdopted: async () => lifecycle.onAdopted() },
  });
  const prepared = await prepare(key, { ...options });
  const run = createQueueTestRun({ prompt: "hello" });
  expect(prepared.created).toBe(false);
  expect(readReplySourceInput(prepared.options)).toBe(input);
  bindReplySourceToFollowup({ ...prepared.options }, run);
  expect(run.controllerInput).toBe(input);
  expect(input.source).toBe(run);
  expect(input.mailbox.entries).toEqual([input]);
  expect(lifecycle).not.toHaveProperty("controllerInput");
  retireSessionControllerInput(input);
});

it("captures physical source rather than native command target before preparation", async () => {
  const source = await prepare(
    { SessionKey: key, CommandTargetSessionKey: "agent:main:other" },
    undefined,
    "/test/actual.sqlite",
  );
  expect(source.input?.mailbox.owner.target).toMatchObject({
    sessionKey: key,
    storeScope: "/test/actual.sqlite",
  });
  const otherStore = await prepare(key, undefined, "/test/other.sqlite");
  expect(otherStore.input?.mailbox).not.toBe(source.input?.mailbox);
  retireUnadoptedReplySource(source.input);
  retireUnadoptedReplySource(otherStore.input);
});

it("moves the native continuation itself, preserving custody and target backlog", async () => {
  const slash = "agent:main:slash";
  const source = await prepare(slash);
  const input = source.input!;
  const { mailbox: previous, instance, custody, settlement } = input;
  const older = reserve();
  retargetReplySourceForExecution({
    cfg: {},
    ctx: nativeContext(key, slash),
    options: source.options,
    sessionKey: key,
    storePath: "/test/source.sqlite",
    agentId: "main",
  });
  expect(readReplySourceInput(source.options)).toBe(input);
  expect(input.instance).toBe(instance);
  expect(input.custody).toBe(custody);
  expect(input.settlement).toBe(settlement);
  expect(previous.entries).not.toContain(input);
  expect(input.mailbox).toBe(older.mailbox);
  expect(input.mailbox.entries).toEqual([older, input]);
  expect(tryClaimSessionControllerTask(input)).toBeUndefined();
  retireSessionControllerInput(older);
  await older.settlement.promise;
  const claim = tryClaimSessionControllerTask(input)!;
  expect(claim.inputs).toEqual([input]);
  releaseSessionControllerClaim(claim);
});

it("moves a native command into its own agent's global chat", async () => {
  const cfg: OpenClawConfig = {
    session: { scope: "global", store: target.storeScope },
    agents: { ownership: "explicit", entries: { main: {}, work: {} } },
  };
  const ctx = nativeContext("agent:work:main", "agent:work:slack:slash:u7");
  const source = await prepareReplySourceInput(ctx, cfg, undefined);
  const retarget = (agentId: string) =>
    retargetReplySourceForExecution({
      cfg,
      ctx,
      options: source.options,
      sessionKey: "global",
      storePath: "/test/work.sqlite",
      agentId,
    });
  expect(() => retarget("main")).toThrow("Reply execution target differs from its captured source");
  retarget("work");
  expect(source.input?.mailbox.owner.target).toMatchObject({
    sessionKey: "global",
    storeScope: "/test/work.sqlite",
  });
  retireUnadoptedReplySource(source.input);
});

it.each([
  ["Agent:Main:Main:Thread:$MixedCaseEvent", "agent:main:main:thread:$MixedCaseEvent"],
  [
    "agent:main:matrix:channel:!MixedCase:server:thread:$Event",
    "agent:main:matrix:channel:!MixedCase:server:thread:$Event",
  ],
])("captures the initialized identity for %s", async (sourceKey, expectedKey) => {
  const ctx = { SessionKey: sourceKey, Provider: "matrix" };
  const source = await prepare(ctx);
  const sessionKey = resolveSessionKey("per-sender", ctx, "main", "main");
  expect(sessionKey).toBe(expectedKey);
  expect(source.input?.mailbox.owner.target?.sessionKey).toBe(expectedKey);
  expect(() =>
    retargetReplySourceForExecution({
      cfg: {},
      ctx,
      options: source.options,
      sessionKey,
      storePath: target.storeScope,
      agentId: "main",
    }),
  ).not.toThrow();
  expect(() =>
    retargetReplySourceForExecution({
      cfg: {},
      ctx,
      options: source.options,
      sessionKey: "agent:main:unrelated",
      storePath: target.storeScope,
      agentId: "main",
    }),
  ).toThrow("Reply execution target differs from its captured source");
  retireUnadoptedReplySource(source.input);
});

it("does not invent a mailbox for a sessionless source", async () => {
  const prepared = await prepareReplySourceInput({}, {}, undefined);
  expect(prepared.input).toBeUndefined();
});

it("preserves lifecycle cancellation without reserving input", async () => {
  const caller = new AbortController();
  const lifecycle = new AbortController();
  const reason = new Error("source cancelled");
  lifecycle.abort(reason);
  const prepared = await prepare(key, {
    abortSignal: caller.signal,
    turnAdoptionLifecycle: { abortSignal: lifecycle.signal, onAdopted() {} },
  });
  expect(caller.signal.aborted).toBe(false);
  expect(prepared.options.abortSignal?.aborted).toBe(true);
  expect(prepared.options.abortSignal?.reason).toBe(reason);
  expect(prepared.input).toBeUndefined();
  expect(getExistingSessionControllerMailbox(key, target)).toBeUndefined();
});

it("keeps newest interrupt priority after older policy refinement and through delivery", async () => {
  const older = reserve();
  updateSessionControllerSourcePolicy(older, { mode: "interrupt", cap: 2 });
  const newest = reserve();
  updateSessionControllerSourcePolicy(newest, { mode: "interrupt", cap: 3 });
  updateSessionControllerSourcePolicy(older, { mode: "interrupt", cap: 4 });
  expect(older.policy).toEqual({ mode: "interrupt", cap: 4 });
  expect(older.mailbox.priority).toBe(newest);
  expect(older.mailbox.entries).toEqual([older, newest]);
  updateSessionControllerSourcePolicy(older, { mode: "followup" });
  expect(tryClaimSessionControllerTask(older)).toBeUndefined();
  expect(older.phase).toBe("preparing");
  const claim = tryClaimSessionControllerTask(newest)!;
  expect(claim.inputs).toEqual([newest]);
  const operation = createReplyOperation({
    mailboxClaim: claim,
    target,
    sessionKey: key,
    sessionId: "source-session",
    resetTriggered: false,
  });
  const run = createQueueTestRun({ prompt: "hello" });
  bindReplySourceToFollowup(bindReplySourceInput({}, newest), run);
  expect(newest.mailbox.entries).toEqual([older, newest]);
  const raw = createDeferred();
  operation.completeWithAfterClearBarrier(raw.promise);
  releaseSessionControllerClaim(claim);
  const selected = vi.fn();
  const next = claimSessionControllerTask(older, selected, "queued_followup");
  await Promise.resolve();
  expect(selected).not.toHaveBeenCalled();
  raw.resolve();
  await operation.ownerSettlement;
  const nextClaim = await next;
  expect(selected).toHaveBeenCalledOnce();
  releaseSessionControllerClaim(nextClaim);
});
