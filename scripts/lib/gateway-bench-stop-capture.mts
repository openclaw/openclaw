import assert from "node:assert/strict";
import path from "node:path";
import { getProcessStartTime } from "../../src/shared/pid-alive.ts";

export function stopHostCapturePath(directory: string, pid: number, threadId: number) {
  const startTicks = getProcessStartTime(pid);
  assert(startTicks !== null, "Missing Stop observer process birth");
  return path.join(directory, `${pid}-${startTicks}-${threadId}.json`);
}
