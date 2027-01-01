import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";

const THREAD_NAME = /^spaces\/[^/\s?#]+\/threads\/[^/\s?#]+$/u;

function matchesThread(space: string, name: string) {
  return THREAD_NAME.test(name) && name.startsWith(`${space}/threads/`);
}

function invalidThread() {
  return new PlatformMessageNotDispatchedError(
    "Set --thread-id to spaces/{space}/threads/{thread} in the target Google Chat space.",
    { cause: undefined, retryable: false },
  );
}

export function readGoogleChatThreadId(value: unknown): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !THREAD_NAME.test(value.trim())) {
    throw invalidThread();
  }
  return value.trim();
}

export function requireGoogleChatThread(space: string, thread?: string) {
  if (!thread || !matchesThread(space, thread)) {
    throw invalidThread();
  }
  return thread;
}

export function resolveGoogleChatThread(
  space: string,
  threadId?: string | number | null,
  replyTo?: string | null,
) {
  if (threadId != null) {
    return requireGoogleChatThread(space, String(threadId));
  }
  return replyTo && matchesThread(space, replyTo) ? replyTo : undefined;
}
