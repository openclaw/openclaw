import { afterEach, expect, it } from "vitest";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { upsertSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import { persistSessionTranscriptTurn } from "./session-accessor.transcript-turn.js";

afterEach(() => closeOpenClawAgentDatabasesForTest());

const requester = { agentId: "main", sessionKey: "agent:main:dashboard:release-review" };
const from = (sourceSessionKey: string) => ({
  provenance: { kind: "inter_session", sourceSessionKey, sourceTool: "sessions_send" },
});
const steer = (extra: object) => ({
  role: "user",
  content: "Include the docs status too.",
  idempotencyKey: "steer:user",
  __openclaw: { steerTargetRunId: "peer-run" },
  ...extra,
});
const forged = { agentId: "main", sessionKey: "agent:main:dashboard:forged" };

it.each<
  [string, { ordinary?: boolean; steer?: object; reply?: object }, typeof requester | undefined]
>([
  ["a peer request", {}, requester],
  ["the same session steering", { steer: steer(from(requester.sessionKey)) }, requester],
  ["a write hook that changes the field", { reply: { replyRecipient: forged } }, requester],
  ["a person steering", { steer: steer({}) }, undefined],
  ["another session steering", { steer: steer(from("agent:main:dashboard:docs")) }, undefined],
  ["a subagent steering", { steer: steer(from("agent:main:subagent:docs")) }, undefined],
  [
    "a request without a recipient",
    { ordinary: true, reply: { replyRecipient: forged } },
    undefined,
  ],
  ["another run", { reply: { runId: "active-run" } }, undefined],
])("records who the final reply is for after %s", async (_case, input, expected) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      env: state.env,
      sessionKey: "agent:main:main",
      sessionId: "home",
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const append = async (message: object) => {
      const result = await persistSessionTranscriptTurn(scope, {
        touchSessionEntry: true,
        updateMode: "none",
        messages: [{ message }],
      });
      return result.messages[0]?.message;
    };
    await append({
      role: "user",
      content: "Check the release notes draft.",
      idempotencyKey: "peer-run:user",
      ...from(requester.sessionKey),
      __openclaw: input.ordinary ? {} : { replyRecipient: requester },
    });
    const step = await append({
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "read", name: "read", arguments: {} }],
      __openclaw: { runId: "peer-run" },
    });
    expect(step).not.toHaveProperty("__openclaw.replyRecipient");
    if (input.steer) {
      await append(input.steer);
    }
    const reply = await append({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "The release notes are ready." }],
      __openclaw: { runId: "peer-run", ...input.reply },
    });
    expect(reply).toHaveProperty("__openclaw.runId");
    expect(Reflect.get(Reflect.get(reply as object, "__openclaw"), "replyRecipient")).toEqual(
      expected,
    );
  });
});
