import fs from "node:fs/promises";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";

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

export function cliMessage(
  sessionId: string,
  uuid: string,
  role: string,
  content: string,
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

export function transcriptMessage(
  id: string,
  parentId: string | null,
  role: string,
  timestamp: number,
  content: string,
  extra: Record<string, unknown> = {},
) {
  return { type: "message", id, parentId, message: { role, timestamp, content, ...extra } };
}
