import { randomBytes } from "node:crypto";
import { isProcessSessionIdTaken } from "./bash-process-registry.js";
import { createSessionSlug } from "./session-slug.js";

const bootId = randomBytes(6).toString("hex");

export function createProcessSessionId(): string {
  return `${createSessionSlug((slug) => isProcessSessionIdTaken(`${slug}:${bootId}`))}:${bootId}`;
}

export function missingProcessMessage(id: string): string {
  const previousBoot = /:([a-f0-9]{12})$/.exec(id)?.[1];
  const reason =
    previousBoot && previousBoot !== bootId
      ? `Process ${id} belongs to a different Gateway boot and is not tracked here.`
      : `Process ${id} is no longer tracked or is outside this session's scope.`;
  return `${reason} A missing handle does not prove the command stopped or had no side effects. Use process list to find an in-scope handle for the original command, then poll/log it if available. Check saved output and external state before retrying; repeat only when safe.`;
}
