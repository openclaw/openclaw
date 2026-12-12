import type { ExecRequestIdentity } from "../infra/exec-request-context.js";

type SessionWorkStart = Pick<ExecRequestIdentity, "storePath" | "workerRequester"> & {
  assertTargetCurrent: () => void;
};

const starts = new WeakMap<object, SessionWorkStart>();

export function bindSessionWorkStart<T extends object>(target: T, facts: SessionWorkStart): T {
  const requester = facts.workerRequester;
  const write = requester?.sessionWrite;
  const sessionWrite =
    write &&
    Object.freeze({
      ...write,
      scopes: Object.freeze([...write.scopes]),
      ...(write.sessions
        ? {
            sessions: Object.freeze({
              others: write.sessions.others,
              ...(write.sessions.maxInvitedAccess
                ? { maxInvitedAccess: write.sessions.maxInvitedAccess }
                : {}),
            }),
          }
        : {}),
    });
  starts.set(target, {
    ...facts,
    ...(requester ? { workerRequester: Object.freeze({ ...requester, sessionWrite }) } : {}),
  });
  return target;
}

export function readSessionWorkStart(target: object | undefined): SessionWorkStart | undefined {
  return target && starts.get(target);
}
