function matchesThread(space: string, name: string) {
  return (
    /^spaces\/[^/\s?#]+\/threads\/[^/\s?#]+$/u.test(name) && name.startsWith(`${space}/threads/`)
  );
}

export function requireGoogleChatThread(space: string, thread?: string) {
  if (!thread || !matchesThread(space, thread)) {
    throw new Error(
      "Set --thread-id to spaces/{space}/threads/{thread} in the target Google Chat space.",
    );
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
