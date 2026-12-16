import { randomUUID } from "node:crypto";

export function createExecAutoReviewId(toolCallId: string, observed: boolean): string {
  return `guardian:${observed ? randomUUID() : toolCallId}`;
}
