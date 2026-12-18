import {
  sessionChangeScopeAffectsStoredRows,
  sessionChanges,
} from "../sessions/session-row-changes.js";

export type ParentResetWatch = Readonly<{
  signal: AbortSignal;
  stop: () => void;
}>;

export function watchParentReset(params: {
  parentSessionKey: string;
  assertCurrent: () => void;
}): ParentResetWatch {
  const controller = new AbortController();
  let unsubscribe: (() => void) | undefined;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = undefined;
  };
  unsubscribe = sessionChanges.subscribeFacts((change) => {
    const relevant =
      "all" in change
        ? sessionChangeScopeAffectsStoredRows(change)
        : change.sessionKey === params.parentSessionKey;
    if (!relevant) {
      return;
    }
    try {
      params.assertCurrent();
    } catch (error) {
      stop();
      controller.abort(error);
    }
  });
  return { signal: controller.signal, stop };
}
