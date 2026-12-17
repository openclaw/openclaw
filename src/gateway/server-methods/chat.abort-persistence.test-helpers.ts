import { expectDefined } from "@openclaw/normalization-core";
import { expect } from "vitest";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { isTextContentBlock } from "../../agents/content-blocks.js";

export type TranscriptLine = { message?: Record<string, unknown> };

export function collectMessagesWithIdempotencyKey(
  lines: TranscriptLine[],
  idempotencyKey: string,
): Record<string, unknown>[] {
  return lines.flatMap(({ message }) =>
    message?.idempotencyKey === idempotencyKey ? [message] : [],
  );
}

export function findMessageWithIdempotencyKey(
  lines: TranscriptLine[],
  idempotencyKey: string,
): Record<string, unknown> | undefined {
  return lines.find(({ message }) => message?.idempotencyKey === idempotencyKey)?.message;
}

export function collectAssistantRowsWithText(
  lines: TranscriptLine[],
  text: string,
): Record<string, unknown>[] {
  return lines
    .map((line) => line.message)
    .filter(
      (message): message is Record<string, unknown> =>
        message?.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((block) => isTextContentBlock(block) && block.text === text),
    );
}

export const expectRecord = createRequireRecord("object", "expected-label");

export function expectAbortPayload(
  payload: unknown,
  expected?: { aborted?: boolean; runIds?: string[] },
) {
  const actual = expectRecord(payload, "abort payload");
  expect(actual.aborted).toBe(expected?.aborted ?? true);
  if (expected?.runIds) {
    expect(actual.runIds).toEqual(expected.runIds);
  }
  return actual;
}

export function expectAbortPayloadContainsRunIds(payload: unknown, runIds: string[]) {
  const actual = expectAbortPayload(payload);
  expect(Array.isArray(actual.runIds)).toBe(true);
  expect(actual.runIds).toEqual(expect.arrayContaining(runIds));
}

export function requireLastRespondCall<TArgs extends unknown[]>(respond: {
  mock: { calls: TArgs[] };
}): TArgs {
  return expectDefined(respond.mock.calls.at(-1), "respond call");
}

export function expectPersistedAbortMessage(
  message: unknown,
  expected: {
    idempotencyKey: string;
    origin: string;
    runId: string;
    stopReason?: string;
  },
) {
  expect(expectRecord(message, "persisted abort message")).toMatchObject({
    idempotencyKey: expected.idempotencyKey,
    ...(expected.stopReason ? { stopReason: expected.stopReason } : {}),
    openclawAbort: { aborted: true, origin: expected.origin, runId: expected.runId },
  });
}
