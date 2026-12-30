import { vi } from "vitest";

type TranscriptAppendParams = Parameters<
  typeof import("openclaw/plugin-sdk/session-transcript-runtime").appendSessionTranscriptMessageByIdentityStrict
>[0];

const transcriptRuntime = vi.hoisted(() => ({
  append: vi.fn(appendPreparedTranscriptMessage),
  appendBatch: vi.fn(async (params: { messages: Array<Record<string, unknown>> }) =>
    params.messages.map((message) => ({
      appended: true,
      message: message.message,
      messageId: (message.eventId as string | undefined) ?? "transcript-message",
    })),
  ),
  publish: vi.fn(async () => undefined),
  appendStrict: vi.fn(async (params: TranscriptAppendParams) => {
    const result = await transcriptRuntime.append(params);
    return result ? { kind: "result" as const, result } : { kind: "suppressed" as const };
  }),
  readVisible: vi.fn(async () => []),
  withWrite: vi.fn(async (_target: unknown, run: (context: never) => unknown) =>
    run({
      readMessageFacts: async () => ({
        anchorsByIdempotencyKey: new Map(),
        existingIdempotencyKeys: new Set<string>(),
        messagesByIdempotencyKey: new Map(),
      }),
    } as never),
  ),
}));

export const transcriptRuntimeMock = transcriptRuntime;

vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    appendSessionTranscriptMessageByIdentity: transcriptRuntime.append,
    appendSessionTranscriptMessageByIdentityStrict: transcriptRuntime.appendStrict,
    appendSessionTranscriptMessagesByIdentity: transcriptRuntime.appendBatch,
    publishSessionTranscriptUpdateByIdentity: transcriptRuntime.publish,
    readVisibleSessionTranscriptMessageEntries: transcriptRuntime.readVisible,
    withSessionTranscriptWrite: transcriptRuntime.withWrite,
  };
});

export async function appendPreparedTranscriptMessage(params: TranscriptAppendParams) {
  const prepare = params.preparation?.prepareMessage;
  const message = prepare ? await prepare(params.message) : params.message;
  return message
    ? { appended: true, message, messageId: params.eventId ?? "transcript-message" }
    : undefined;
}
