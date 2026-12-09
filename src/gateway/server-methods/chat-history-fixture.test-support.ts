import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { chatHistoryHandlers } from "./chat-history-handler.js";
import type { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatMessageGetHandlers } from "./chat-message-get-handler.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

export function appendLocal(
  scope: Parameters<typeof appendTranscriptMessage>[0],
  role: string,
  content: unknown,
  timestamp?: number,
  extra: Record<string, unknown> = {},
  eventId?: string,
) {
  return appendTranscriptMessage(scope, {
    message: { role, content, timestamp, ...extra },
    eventId,
  });
}

export async function seedCliHistory(
  state: OpenClawTestState,
  sessionKey: string,
  incognito = false,
  entry: Parameters<typeof upsertSessionEntryCore>[1] = {},
  projectsDir = path.join(state.home, ".claude", "projects"),
) {
  await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey, sessionId: randomUUID() };
  const cliSessionId = randomUUID();
  const timestamp = Date.parse("2026-09-01T10:00:00Z");
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: incognito ? Date.now() : timestamp,
    ...(incognito ? { incognito: true as const } : {}),
    providerOverride: "claude-cli",
    modelOverride: "claude-sonnet-4-6",
    cliSessionBindings: { "claude-cli": { sessionId: cliSessionId } },
    ...entry,
  });
  const projectDir = path.join(projectsDir, "synthetic-history");
  await fs.mkdir(projectDir, { recursive: true });
  const sourcePath = path.join(projectDir, `${cliSessionId}.jsonl`);
  return {
    scope,
    cliSessionId,
    timestamp,
    sourcePath,
    append: appendLocal.bind(null, scope),
    native: cliMessage.bind(null, cliSessionId),
    write: (rows: unknown[]) => writeCliRows(sourcePath, rows),
  };
}

function cliMessage(
  sessionId: string,
  uuid: string,
  role: string,
  content: string | Record<string, unknown>[],
  timestamp: number,
  parentUuid: string | null = null,
) {
  return {
    type: role,
    uuid,
    parentUuid,
    sessionId,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content },
  };
}

export function writeCliRows(sourcePath: string, rows: unknown[]) {
  return fs.writeFile(sourcePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

export function withCliHistory(
  run: (fixture: Awaited<ReturnType<typeof seedCliHistory>>) => Promise<void>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await run(await seedCliHistory(state, "agent:main:cli-history"));
  });
}

export const withHistoryState = (use: Parameters<typeof withOpenClawTestState>[1]) =>
  withOpenClawTestState({ scenario: "minimal" }, use);

export function seedHistoryTranscript(
  scope: Parameters<typeof replaceTranscriptEvents>[0],
  messages: Array<[string, Record<string, unknown>]>,
) {
  return replaceTranscriptEvents(scope, [
    { type: "session", version: 3, id: scope.sessionId },
    ...messages.map(([id, message], index) => ({
      type: "message",
      id,
      parentId: messages[index - 1]?.[0] ?? null,
      message,
    })),
  ]);
}

export async function seedHistorySession(id: string, entry: Partial<InternalSessionEntry> = {}) {
  const scope = { agentId: "main", sessionKey: `agent:main:${id}`, sessionId: id };
  await upsertSessionEntryCore(scope, { sessionId: id, updatedAt: 1, ...entry });
  return scope;
}

export function historyRpc(
  context: Awaited<ReturnType<typeof createHistoryReadContext>>,
  sessionKey: string,
) {
  return async (
    method: "chat.history" | "chat.startup" | "chat.message.get",
    params: Record<string, unknown> = {},
    options: Partial<
      Pick<
        GatewayRequestHandlerOptions,
        "client" | "acceptsSerializedJson" | "acceptsDeflatedSegments" | "params" | "req"
      >
    > = {},
  ) => {
    const respond = vi.fn<RespondFn>();
    await expectDefined(
      (method === "chat.message.get" ? chatMessageGetHandlers : chatHistoryHandlers)[method],
      "history handler",
    )({
      context,
      params: { sessionKey, ...params },
      req: { type: "req", id: "history-test", method },
      client: null,
      isWebchatConnect: () => false,
      respond,
      ...options,
    });
    expect(respond).toHaveBeenCalledTimes(1);
    return respond;
  };
}

export function historyPayload(respond: ReturnType<typeof vi.fn<RespondFn>>) {
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload, error] = expectDefined(respond.mock.calls[0], "history response");
  expect(error).toBeUndefined();
  expect(ok).toBe(true);
  return expectDefined(asOptionalRecord(payload), "history payload");
}

export function expectHistoryPayload(
  respond: ReturnType<typeof vi.fn<RespondFn>>,
  payload: Record<string, unknown>,
) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(true, expect.objectContaining(payload));
}

export function expectHistoryMessage(
  respond: ReturnType<typeof vi.fn<RespondFn>>,
  message: Record<string, unknown>,
) {
  expectHistoryPayload(respond, { ok: true, message: expect.objectContaining(message) });
}

export function expectHistoryError(
  respond: ReturnType<typeof vi.fn<RespondFn>>,
  error: Record<string, unknown>,
) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, expect.objectContaining(error));
}
