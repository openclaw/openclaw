import path from "node:path";
import { expect, it, vi } from "vitest";
import * as pendingInputs from "../../../config/sessions/session-accessor.pending-inputs.js";
import { attachSessionTranscriptRunId } from "../../../sessions/transcript-events.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { prepareForeignPendingUserTurns } from "./pre-persisted-user-turn.js";

it("freezes foreign input exclusion across reload and provider conversion", async () => {
  const target = {
    agentId: "main",
    sessionId: "foreign-input-freeze",
    sessionKey: "agent:main:foreign-input-freeze",
    storePath: path.resolve("foreign-input-freeze.sqlite"),
  };
  const entries = new Map<string, string>();
  const reads = vi.fn(async () => new Map(entries));
  using _ = vi
    .spyOn(pendingInputs, "prepareForeignLiveSessionPendingInputEntries")
    .mockResolvedValue(reads);
  const foreign: PersistedUserTurnMessage = {
    role: "user",
    content: "accepted foreign input",
    timestamp: 1,
    idempotencyKey: "foreign:user",
  };
  const moved = { ...foreign, idempotencyKey: "background:user" };
  const correction = {
    ...foreign,
    idempotencyKey: "correction:user",
    __openclaw: { steerTargetRunId: "backend" },
  };
  const next = { ...foreign, idempotencyKey: "next:user" };
  const command = attachSessionTranscriptRunId(
    makeAssistantMessageFixture({
      content: [{ type: "toolCall", id: "tests", name: "exec", arguments: {} }],
      stopReason: "toolUse",
    }),
    "background",
  );
  const activeSession = {
    agent: { state: { messages: [foreign, moved, correction, command, next] } },
    subscribe: () => () => {},
  };
  const reconcile = await prepareForeignPendingUserTurns(
    { getSessionTarget: () => target },
    undefined,
    ["background", "backend"],
  );
  entries.set("foreign-entry", "foreign:user");
  const first = await reconcile?.(activeSession, next.idempotencyKey);
  expect(first?.ownsEntry("foreign-entry")).toBe(true);
  expect(first?.ownsEntry("moved-entry", moved.idempotencyKey)).toBe(true);
  expect(activeSession.agent.state.messages).toEqual([next]);
  entries.clear();
  activeSession.agent.state.messages = [foreign];
  const frozen = await reconcile?.(activeSession, undefined);
  expect(activeSession.agent.state.messages).toEqual([]);
  expect(frozen?.ownsEntry("foreign-entry")).toBe(true);
  const calls = reads.mock.calls.length;
  expect(frozen?.omitInput([foreign, moved, correction, command, next])).toEqual([next]);
  expect(reads).toHaveBeenCalledTimes(calls);

  const retry = await prepareForeignPendingUserTurns(
    { getSessionTarget: () => target },
    undefined,
    [],
    ["background", "backend"],
  );
  activeSession.agent.state.messages = [moved, correction, command, next];
  await retry?.(activeSession, moved.idempotencyKey);
  expect(activeSession.agent.state.messages).toEqual([moved, correction, command]);
});
