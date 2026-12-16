import { randomUUID } from "node:crypto";
import { expectDefined, safeParseJsonRecord } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect } from "vitest";
import {
  unwrapToolCallForDisplay,
  unwrapToolResultTextForDisplay,
} from "../agents/tool-display-call.js";
import {
  nestedToolActivityContent,
  readNestedToolActivity,
} from "../sessions/nested-tool-activity.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { isExpectedNativeCommand } from "./gateway-codex-harness.live-helpers.js";

// Inspect persisted calls, not tool-shaped JSON in model prose. Code Mode stores a
// completed nested invocation in one custom row instead of two messages.
function recordedTool(
  messages: unknown[],
  matches: (name: string, args: Record<string, unknown>) => boolean,
) {
  const blocks = messages.flatMap<Record<string, unknown>>((value) => {
    const nested = readNestedToolActivity(value);
    if (nested) {
      return [...nestedToolActivityContent(nested)];
    }
    const message = asOptionalRecord(value);
    if (message?.role === "toolResult") {
      return [message];
    }
    return message?.role === "assistant" && Array.isArray(message.content)
      ? message.content
          .map(asOptionalRecord)
          .filter((b): b is Record<string, unknown> => b?.type === "toolCall")
      : [];
  });
  const call = expectDefined(
    blocks.find((block) => {
      if (block.type !== "toolCall" || typeof block.name !== "string") {
        return false;
      }
      const { name, args } = unwrapToolCallForDisplay({ name: block.name, args: block.arguments });
      return matches(name, asOptionalRecord(args) ?? {});
    }),
    "recorded tool call with the requested arguments",
  );
  const id = call.id;
  expect(id).toEqual(expect.stringMatching(/./u));
  const result = expectDefined(
    blocks
      .slice(blocks.indexOf(call) + 1)
      .find((b) => (b.role === "toolResult" || b.type === "toolResult") && b.toolCallId === id),
    "matching tool result after its call",
  );
  return { id, result };
}

export async function runExecHistoryProbe(params: {
  sessionKey: string;
  shellTool: "bash" | "exec";
  runTurn: (prompt: string) => Promise<string>;
  readMessages: () => Promise<unknown[]>;
}) {
  // Invalid line count: head exits before reading stdin or opening any file.
  const marker = `history-${randomUUID().slice(0, 8)}`;
  const command = `head -n ${marker}`;
  const firstAnswer =
    await params.runTurn(`Run this exact command once with ${params.shellTool === "bash" ? "your native Codex shell tool" : "the exec tool"}: ${command}
The invalid count is deliberate. Do not correct or retry it. Reply only DONE.`);
  const first = await params.readMessages();
  const exec = recordedTool(
    first,
    (name, args) =>
      name === params.shellTool &&
      typeof args.command === "string" &&
      isExpectedNativeCommand(args.command, command),
  );
  const exitCode = asOptionalRecord(exec.result.details)?.exitCode;
  expect(exitCode).toBeGreaterThan(0);
  expect(extractFirstTextBlock(exec.result)).toContain(marker);

  const question = "Which command failed?";
  const answer = await params.runTurn(
    [
      question,
      `Call sessions_history with sessionKey=${params.sessionKey},`,
      "view=exec, failuresOnly=true, matchLimit=1. Do not rerun the command.",
      "From the returned row, report the command, exit=<exitCode>, and its exact messageId.",
    ].join(" "),
  );
  const messages = await params.readMessages();
  const turn = messages.findLastIndex(
    (msg) =>
      asOptionalRecord(msg)?.role === "user" && extractFirstTextBlock(msg)?.includes(question),
  );
  expect(turn, "recorded recall turn").toBeGreaterThanOrEqual(0);
  const lookup = recordedTool(
    messages.slice(turn + 1),
    (name, args) =>
      name === "sessions_history" &&
      args.sessionKey === params.sessionKey &&
      args.view === "exec" &&
      args.failuresOnly === true &&
      args.matchLimit === 1,
  );
  expect(lookup.result.isError).not.toBe(true);
  const text = expectDefined(
    extractFirstTextBlock(lookup.result),
    "model-visible sessions_history result",
  );
  const page = safeParseJsonRecord(unwrapToolResultTextForDisplay(text));
  expect(page?.view).toBe("exec");
  const row = Array.isArray(page?.messages)
    ? page.messages.map(asOptionalRecord).find((item) => item?.toolCallId === exec.id)
    : undefined;
  expect(row).toMatchObject({ status: "failed", exitCode });
  expect(typeof row?.command === "string" && isExpectedNativeCommand(row.command, command)).toBe(
    true,
  );
  // This store-generated anchor isn't in either prompt or in the shell's diagnostic.
  expect(row?.messageId).toEqual(expect.stringMatching(/./u));
  expect(firstAnswer).not.toContain(row?.messageId);
  expect(answer).toContain(row?.messageId);
  expect(answer).toContain(command);
  expect(Number(/\bexit=(\d+)\b/iu.exec(answer)?.[1])).toBe(exitCode);
}
