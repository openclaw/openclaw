import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { recoverTerminalReply } from "../../../packages/gateway-client/src/run-recovery-text.js";
import { makeSettledChild } from "../../../src/agents/subagents/announce/subagent-announce.requester-settle-wake.test-support.js";
import {
  buildRequesterSettleWakeIdentity,
  isRequesterSettleWakeForRun,
} from "../../../src/agents/subagents/registry/subagent-requester-settle-identity.js";
import { createSessionActorMemoryPending } from "../../../src/config/sessions/session-actor-memory-pending.js";
import { createMemoryTestState } from "../../../src/config/sessions/session-actor-memory-publication.test-support.js";
import {
  rankForward,
  verifyAblation,
  type DecisionInput,
  type Support,
} from "./lineage-planner.ts";

const seed = "cc-reply-identity-v1/cc-queue-clean-v1/cc-child-settle-v1";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const fact = "matched-reply-payload";
const offers = [
  { id: "reply", observes: fact },
  { id: "queue", observes: "pending-receipts" },
  { id: "child", observes: "wake-ownership" },
].map(({ id, observes }) => ({ id, observes, group: "inspect", safe: true, cost: 1 }));

function compare(input: DecisionInput, before: ReturnType<typeof rankForward>) {
  const [first, second] = input.supports;
  assert(first && second && first.receipt !== second.receipt);
  const rank = (supports: readonly Support[]) => rankForward({ ...input, supports });
  const after = rankForward(input);
  const reverse = rank([second]);
  assert(verifyAblation(input, second.receipt, after, before));
  assert(verifyAblation(input, first.receipt, after, reverse));
  assert(!verifyAblation(input, second.receipt, before, after));
  const controls = [
    reverse,
    rank([first, { ...second, members: first.members }]),
    rank(
      input.supports.map(({ fact: key, members, receipt }) => ({
        fact: key,
        receipt,
        members: ["history-envelope", ...members],
      })),
    ),
    rank([first, { ...second, fact: "unrelated" }]),
  ];
  assert(controls.every((x) => x.chosen === before.chosen));
  assert.equal(before.chosen, "queue");
  assert.equal(after.chosen, "reply");
  assert.deepEqual(rankForward({ ...input, menu: input.menu.toReversed() }), after);
  return { before, after, controls: controls.map((x) => x.chosen) };
}

function reader(sessionId: string, signal: AbortSignal) {
  const scope = { sessionId, sessionKey: "agent:main:study-" + sessionId };
  const turn = (tag: string) => sessionId + "-" + tag;
  const prompt = (tag: string) => ({
    role: "user",
    __openclaw: { idempotencyKey: turn(tag) + ":user" },
  });
  const row = (tag: string, content: string, truncated = false) => ({
    role: "assistant",
    content,
    __openclaw: { id: turn(tag) + "-answer", runId: turn(tag), truncated },
  });
  async function read(tag: string, inline: string | null, payload: string, expandedTag?: string) {
    const calls: string[] = [];
    const delivered: unknown[] = [];
    const answer = row(tag, payload);
    const { __openclaw: metadata } = answer;
    const projection = inline === null ? row(tag, "Preview", true) : row(tag, inline);
    const result = await recoverTerminalReply({
      runId: turn(tag),
      scope,
      signal,
      result: {
        terminalReceipt: { runId: turn(tag), sessionId },
        terminalReply: { disposition: "visible" },
      },
      request: async (method, args) => {
        assert.equal(args.sessionKey, scope.sessionKey);
        calls.push(method);
        if (method === "chat.message.get") {
          assert.equal(args.messageId, metadata.id);
          return { ok: true, message: answer };
        }
        assert.equal(method, "chat.history");
        if (!expandedTag) {
          return { sessionId, messages: [prompt(tag), projection] };
        }
        if (args.offset === undefined) {
          assert.equal(args.limit, 200);
          const newest = expandedTag === "B" ? row("B", "Preview", true) : row("B", payload);
          const filler = Array.from({ length: 99 }, (_, i) => [
            prompt("pad" + i),
            row("pad" + i, "equal"),
          ]).flat();
          return {
            sessionId,
            messages: [...filler, prompt("B"), newest],
            hasMore: true,
            nextOffset: 200,
          };
        }
        assert.equal(args.offset, 200);
        assert.equal(tag, "A");
        return { sessionId, messages: [prompt("A"), projection], hasMore: false };
      },
      onMessage: (message) => delivered.push(message),
    });
    assert.deepEqual(delivered, [answer]);
    assert.equal(result.outputText, payload);
    const history = expandedTag && tag === "A" ? 2 : 1;
    const expected = Array<string>(history).fill("chat.history");
    if (inline === null) {
      expected.push("chat.message.get");
    }
    assert.deepEqual(calls, expected);
    return { calls, bytes: digest(result.outputText), occurrence: digest(metadata.id) };
  }
  const sample = async (expanded: boolean) => {
    const pull = (text: string) => read("target", expanded ? null : text, text);
    const base = await pull("answer α");
    const variant = await pull("answer β");
    assert.equal(base.occurrence, variant.occurrence);
    assert.notEqual(base.bytes, variant.bytes);
    assert.deepEqual(base.calls, variant.calls);
    const source = base.calls.at(-1);
    assert(source);
    const observation = { base, variant };
    const support: Support = {
      fact,
      members: [source],
      receipt: digest(JSON.stringify(observation)),
    };
    return { observation, support };
  };
  async function inspect() {
    const outputs = [];
    for (const order of [
      ["A", "B"],
      ["B", "A"],
    ]) {
      for (const tag of order) {
        const hit = await read(tag, tag === order[0] ? null : "equal", "equal", order[0]);
        outputs.push({ tag, calls: hit.calls, bytes: hit.bytes });
      }
    }
    return outputs;
  }
  return { sample, inspect };
}

function inspectQueue(id: string) {
  const scope = { sessionKey: "agent:main:study-" + id, sessionId: id };
  const state = createMemoryTestState(scope.sessionKey, {
    sessionId: id,
    updatedAt: 1,
    incognito: true,
  });
  const owner = createSessionActorMemoryPending(state, {
    agentId: "main",
    path: ":memory:study",
    admit() {},
  });
  const run = (tag: string) => id + "-" + tag;
  const message = (tag: string) => ({
    role: "user",
    timestamp: 1,
    content: "equal",
    idempotencyKey: run(tag) + ":user",
  });
  const event = { type: "message", id: run("saved"), message: message("A") };
  state.events.push({ rawSeq: 1, event, eventJson: JSON.stringify(event) });
  state.hot.transcript.idempotency.push({
    key: event.message.idempotencyKey,
    eventId: event.id,
    rawSeq: 1,
  });
  for (const tag of ["B", "C", "D"]) {
    const target = { ...scope, idempotencyKey: message(tag).idempotencyKey };
    const expected = owner.read({ ...target, kind: "stage", trackCompletion: true });
    assert(expected.kind === "stage");
    owner.mutate({
      ...target,
      kind: "stage",
      expected,
      trackCompletion: true,
      inputId: run(tag) + "-input",
      requestHash: digest(run(tag)),
      lifecycleGeneration: id,
      runId: run(tag),
      messageJson: JSON.stringify(message(tag)),
    });
  }
  const query = {
    ...scope,
    limit: 1,
    queuedOnly: true as const,
    liveInputIds: [run("C") + "-input"],
  };
  const newest = owner.history(query);
  assert.equal(newest.total, 2);
  assert.notEqual(newest.nextBefore, undefined);
  const older = owner.history({ ...query, before: newest.nextBefore });
  assert.deepEqual(
    [...newest.rows, ...older.rows].map((r) => r.run_id),
    [run("D"), run("B")],
  );
  assert.equal(older.nextBefore, undefined);
  const lookup = { ...scope, runIds: ["D", "A", "C", "B", "A"].map(run) };
  const rows = owner.receipts(lookup).toSorted((a, b) => a.runId.localeCompare(b.runId));
  assert.deepEqual(rows, [
    { runId: run("A"), state: "consumed", consumedByEventId: event.id },
    ...["B", "C", "D"].map((tag) => ({ runId: run(tag), state: "pending" })),
  ]);
  assert.deepEqual(owner.receipts({ ...lookup, sessionId: id + "-different" }), []);
  return {
    pages: [newest, older].map((p) => p.rows.map((r) => r.run_id.slice(-1))),
    states: rows.map((r) => r.state),
  };
}

function inspectWake(id: string) {
  const owner = { requesterSessionKey: "agent:main:study-" + id, requesterAgentId: "main" };
  const prefix = id + "-".repeat(105);
  const batchRunIds: [string, string] = [prefix + "b", prefix + "a"];
  const checks: boolean[][] = [];
  for (const rearmGeneration of [1, 2]) {
    const wake = {
      batchRunIds,
      rearmGeneration,
      status: "pending" as const,
      attemptCount: 2,
      nextAttemptAt: 30_000,
    };
    const members = batchRunIds.map((runId) =>
      makeSettledChild({
        ...owner,
        runId,
        requesterSettleWake: structuredClone(wake),
      }),
    );
    const runsById = new Map(members.map((m) => [m.runId, m]));
    const identify = (gen: number, ids: string[]) =>
      buildRequesterSettleWakeIdentity({
        ...owner,
        batchRunIds: ids,
        rearmGeneration: gen,
        retainedWake: wake,
      });
    const current = identify(rearmGeneration, batchRunIds);
    assert.deepEqual(identify(rearmGeneration, batchRunIds.toReversed()), current);
    const previous = current.retainedRunId;
    assert(
      previous &&
        previous.length <= 256 &&
        previous.endsWith(":yield-" + rearmGeneration + ":retry-1"),
    );
    const other = identify(3 - rearmGeneration, batchRunIds).retainedRunId;
    const sibling = identify(rearmGeneration, [
      batchRunIds[0],
      batchRunIds[1] + "-other",
    ]).retainedRunId;
    assert(other && sibling);
    for (const entry of members) {
      const observed: boolean[] = [previous, current.runId, other, sibling].map((runId): boolean =>
        isRequesterSettleWakeForRun({ ...owner, entry, runId, runsById }),
      );
      assert.deepEqual(observed, [true, false, false, false]);
      checks.push(observed);
    }
  }
  return checks;
}

async function episode(signal: AbortSignal) {
  const id = randomUUID();
  const source = reader(id, signal);
  const one = await source.sample(false);
  const input: DecisionInput = {
    seed,
    step: 0,
    state: "observed",
    menu: offers,
    history: [],
    witnesses: [],
    supports: [one.support],
    remaining: offers.length,
  };
  const before = rankForward(input);
  const two = await source.sample(true);
  assert.equal(one.observation.base.occurrence, two.observation.base.occurrence);
  assert.equal(one.observation.base.bytes, two.observation.base.bytes);
  const live = { ...input, supports: [one.support, two.support] };
  const decision = compare(live, before);
  const history: Array<DecisionInput["history"][number]> = [];
  const actions = [];
  while (history.length < offers.length) {
    signal.throwIfAborted();
    const menu = offers.filter((o) => !history.some((p) => p.id === o.id));
    const ranked = rankForward({
      ...live,
      menu,
      step: history.length,
      history,
      remaining: menu.length,
    });
    if (!history.length) {
      assert.deepEqual(ranked, decision.after);
    }
    const choice = menu.find((o) => o.id === ranked.chosen);
    assert(choice);
    const result =
      choice.id === "reply"
        ? await source.inspect()
        : choice.id === "queue"
          ? inspectQueue(id)
          : inspectWake(id);
    actions.push({ id: choice.id, result });
    history.push({ id: choice.id, group: choice.group, state: input.state });
  }
  return { observations: [one.observation, two.observation] as const, decision, actions };
}

export async function inspectSurfaces(signal: AbortSignal, path: string) {
  assert(isAbsolute(path));
  const trials = [await episode(signal), await episode(signal)] as const;
  assert.notEqual(
    trials[0].observations[0].base.occurrence,
    trials[1].observations[0].base.occurrence,
  );
  assert.deepEqual(trials[0].actions, trials[1].actions);
  await writeFile(path, JSON.stringify({ seed, trials }) + "\n", { flag: "wx", mode: 0o600 });
}
