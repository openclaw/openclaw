import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
  makeZeroUsageSnapshot,
} from "../../plugin-sdk/agent-harness-attempt-runtime.js";
import { resolveStorePath, upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionTurnHistory } from "./session-turn-history.js";

const attribution = { api: "acp", provider: "fixture", modelId: "test-model" };
const answer = (text: string, idempotencyKey: string) => ({
  role: "assistant" as const,
  api: attribution.api,
  provider: attribution.provider,
  model: attribution.modelId,
  content: [{ type: "text" as const, text }],
  stopReason: "stop" as const,
  timestamp: 1,
  usage: makeZeroUsageSnapshot(),
  idempotencyKey,
});
const toolGroup = () => [
  {
    ...createAgentHarnessToolCallMessage(attribution, { id: "t1", name: "read", arguments: {} }, 1),
    idempotencyKey: "t1:call",
  },
  {
    ...createAgentHarnessToolResultMessage(
      { id: "t1", name: "read", text: "ok", isError: false },
      2,
    ),
    idempotencyKey: "t1:result",
  },
];

let state: OpenClawTestState;
let stopListening = () => {};
const scope = {
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:session-1",
  storePath: "",
};
beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "turn-history-", applyEnv: true });
  scope.storePath = resolveStorePath(undefined, { agentId: scope.agentId });
  await upsertSessionEntry({ ...scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } });
});
afterEach(async () => {
  stopListening();
  await state.cleanup();
});
const savedKeys = async () =>
  (await readVisibleSessionTranscriptMessageEntries(scope)).map((entry) => entry.idempotencyKey);

it("saves a retried turn once, in order, behind a slow user save", async () => {
  const published: unknown[] = [];
  stopListening = onInternalSessionTranscriptUpdate((update) => {
    published.push(update.assistantItemIds);
  });
  for (let run = 0; run < 2; run += 1) {
    const history = createSessionTurnHistory({ ...scope, runId: "run-1", config: {} });
    const slow = Promise.withResolvers<void>();
    const saves = [
      history.append([answer("first", "a1")], { itemIds: ["live-1"] }),
      history.user(() => slow.promise),
      history.append(toolGroup()),
      history.append([answer("second", "a2")], { itemIds: ["live-2"] }),
    ];
    await saves[0];
    expect(await savedKeys()).toEqual(run === 0 ? ["a1"] : ["a1", "t1:call", "t1:result", "a2"]);
    slow.resolve();
    await Promise.all(saves);
  }
  expect(await savedKeys()).toEqual(["a1", "t1:call", "t1:result", "a2"]);
  expect(published).toEqual([["live-1"], undefined, undefined, ["live-2"]]);
});

it("rejects later saves once one failed, so no later text hides a gap", async () => {
  let allowed = false;
  const history = createSessionTurnHistory({
    ...scope,
    runId: "run-1",
    config: {},
    source: () => {
      if (!allowed) {
        throw new Error("turn is no longer current");
      }
    },
  });
  await expect(history.append([answer("lost", "a1")])).rejects.toThrow("no longer current");
  allowed = true;
  await expect(history.append([answer("later", "a2")])).rejects.toThrow("no longer current");
  expect(await savedKeys()).toEqual([]);
});
