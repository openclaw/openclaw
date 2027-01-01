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
      ? `Process ${id} was started before the Gateway restarted and is no longer tracked.`
      : `Process ${id} is no longer tracked or is outside this session's scope.`;
  return `${reason} A missing handle does not prove the command stopped or had no side effects. Use process list to find the original command. If you can identify it, use its full ID with poll or log. Check saved output and external state before retrying. Repeat only when safe.`;
}
