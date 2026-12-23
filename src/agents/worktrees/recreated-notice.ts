import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";

export const WORKTREE_RECREATED_NOTICE =
  "This session's workspace was recreated because its previous checkout was gone. Uncommitted files may be missing. Check the workspace before you continue, and tell the user if work is missing.";

type NoticeFragment = { kind: "runtime-instruction"; text: string };

type NoticeCarrier<T> = {
  prompt?: string;
  trigger?: string;
  currentInboundContext?: { text?: string; fragments?: readonly { text?: string }[] };
  runtimeContextFragments?: T[];
};

const MAX_OWED_NOTICES = 1_000;
const owedNotices = new Map<string, { worktreeId: string; release: () => void }>();

function clearOwedNotice(sessionKey: string): void {
  owedNotices.get(sessionKey)?.release();
  owedNotices.delete(sessionKey);
}

export function oweRecreatedNotice(sessionKey: string, worktreeId: string): void {
  clearOwedNotice(sessionKey);
  const release = onSessionIdentityMutation((mutation) => {
    if (mutation.kind !== "create" && mutation.previous.sessionKeys.includes(sessionKey)) {
      clearOwedNotice(sessionKey);
    }
  });
  owedNotices.set(sessionKey, { worktreeId, release });
  const oldest = owedNotices.keys().next().value;
  if (owedNotices.size > MAX_OWED_NOTICES && oldest !== undefined) {
    clearOwedNotice(oldest);
  }
}

export function readOwedRecreatedNotice(
  sessionKey: string,
  worktreeId: string,
): string | undefined {
  return owedNotices.get(sessionKey)?.worktreeId === worktreeId
    ? WORKTREE_RECREATED_NOTICE
    : undefined;
}

export function carriesRecreatedNotice(params: NoticeCarrier<{ text?: string }>): boolean {
  return (
    params.prompt?.includes(WORKTREE_RECREATED_NOTICE) === true ||
    params.currentInboundContext?.text?.includes(WORKTREE_RECREATED_NOTICE) === true ||
    [
      ...(params.currentInboundContext?.fragments ?? []),
      ...(params.runtimeContextFragments ?? []),
    ].some(({ text }) => text === WORKTREE_RECREATED_NOTICE)
  );
}

export function appendRecreatedNotice<T extends { text?: string }>(
  params: NoticeCarrier<T>,
  notice: string | undefined,
): Array<T | NoticeFragment> | undefined {
  if (!notice || params.trigger === "memory" || carriesRecreatedNotice(params)) {
    return params.runtimeContextFragments;
  }
  return [...(params.runtimeContextFragments ?? []), { kind: "runtime-instruction", text: notice }];
}

export function settleRecreatedNotice(
  sessionKey: string | undefined,
  params: NoticeCarrier<{ text?: string }>,
): void {
  if (sessionKey && owedNotices.has(sessionKey) && carriesRecreatedNotice(params)) {
    clearOwedNotice(sessionKey);
  }
}
