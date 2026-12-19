import path from "node:path";
import {
  listStoredMemoryHostEvents,
  normalizeMemoryHostEventRecordForStorage,
  registerMemoryHostEvent,
} from "./event-store.js";
import type { MemoryHostEvent, MemoryHostEventRecord } from "./event-types.js";

export { normalizeMemoryHostEventRecordForStorage };

const MEMORY_HOST_EVENT_LOG_RELATIVE_PATH = path.join("memory", ".dreams", "events.jsonl");

export function resolveMemoryHostEventLogPath(workspaceDir: string): string {
  return path.join(workspaceDir, MEMORY_HOST_EVENT_LOG_RELATIVE_PATH);
}

export async function appendMemoryHostEvent(
  workspaceDir: string,
  event: MemoryHostEventRecord,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  await registerMemoryHostEvent({
    workspaceDir,
    event,
    ...(options.env ? { env: options.env } : {}),
  });
}

export async function readMemoryHostEventRecords(params: {
  workspaceDir: string;
  limit?: number;
  type?: MemoryHostEventRecord["type"];
  env?: NodeJS.ProcessEnv;
}): Promise<MemoryHostEventRecord[]> {
  const events = (await listStoredMemoryHostEvents(params)).map((entry) => entry.value.event);
  return applyMemoryHostEventLimit(events, params.limit);
}

function applyMemoryHostEventLimit<T>(events: T[], limit: number | undefined): T[] {
  if (!Number.isFinite(limit)) {
    return events;
  }
  const normalizedLimit = Math.max(0, Math.floor(limit as number));
  return normalizedLimit === 0 ? [] : events.slice(-normalizedLimit);
}

export async function readMemoryHostEvents(params: {
  workspaceDir: string;
  limit?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<MemoryHostEvent[]> {
  const events = await readMemoryHostEventRecords({
    workspaceDir: params.workspaceDir,
    ...(params.env ? { env: params.env } : {}),
  });
  const legacyEvents = events.filter(
    (event): event is MemoryHostEvent => event.type !== "memory.recall.skipped",
  );
  return applyMemoryHostEventLimit(legacyEvents, params.limit);
}
