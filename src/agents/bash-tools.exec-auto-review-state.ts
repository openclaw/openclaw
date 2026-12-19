import { randomUUID } from "node:crypto";

/** Keep unobserved review IDs compatible with saved tool results. */
export function createExecAutoReviewId(toolCallId: string, observed: boolean): string {
  return `guardian:${observed ? randomUUID() : toolCallId}`;
}
