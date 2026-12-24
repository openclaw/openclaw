import { expect, it } from "vitest";
import {
  createAcpPromptUpdates,
  withAcpLedgerMessageIds,
  type AcpEventLedgerEntry,
} from "./event-ledger.types.js";

const entry = (
  seq: number,
  runId: string | undefined,
  update: AcpEventLedgerEntry["update"],
): AcpEventLedgerEntry => ({
  seq,
  at: seq,
  sessionId: "session",
  sessionKey: "key",
  ...(runId ? { runId } : {}),
  update,
});

const chunk = (sessionUpdate: "user_message_chunk" | "agent_message_chunk", text: string) =>
  ({ sessionUpdate, content: { type: "text", text } }) as AcpEventLedgerEntry["update"];

it("records one messageId across every block of a prompt", () => {
  expect(
    createAcpPromptUpdates(
      [
        { type: "text", text: "Retry me" },
        { type: "text", text: " (again)" },
      ],
      "run-2:user",
    ),
  ).toEqual([
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Retry me" },
      messageId: "run-2:user",
    },
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: " (again)" },
      messageId: "run-2:user",
    },
  ]);
});

it("backfills distinct identities for legacy chunks without messageId", () => {
  const events = withAcpLedgerMessageIds([
    entry(1, "run-1", chunk("user_message_chunk", "Retry me")),
    entry(2, "run-1", chunk("user_message_chunk", " (again)")),
    entry(3, "run-2", chunk("user_message_chunk", "Retry me")),
    entry(4, "run-2", chunk("agent_message_chunk", "Work")),
    entry(5, "run-2", chunk("agent_message_chunk", "ing")),
    entry(6, undefined, chunk("user_message_chunk", "Later")),
    entry(7, undefined, chunk("user_message_chunk", "Later again")),
  ]);
  expect(events.map(({ update }) => (update as { messageId?: string }).messageId)).toEqual([
    "run-1:user",
    "run-1:user",
    "run-2:user",
    "run-2:agent:4",
    "run-2:agent:4",
    "ledger-6",
    "ledger-7",
  ]);
});
