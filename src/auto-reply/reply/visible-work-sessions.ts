import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { GetReplyOptions, VisibleWorkSession } from "../get-reply-options.types.js";

type VisibleWorkSessionReporter = {
  requesterSessionKey: string;
  report: NonNullable<GetReplyOptions["onVisibleWorkSessions"]>;
  active: boolean;
};

const reporters = resolveGlobalSingleton<AsyncLocalStorage<VisibleWorkSessionReporter | undefined>>(
  Symbol.for("openclaw.visibleWorkSessionReporter"),
  () => new AsyncLocalStorage<VisibleWorkSessionReporter | undefined>(),
);

export async function withVisibleWorkSessionReporter<T>(
  params: {
    requesterSessionKey?: string;
    report?: GetReplyOptions["onVisibleWorkSessions"];
  },
  run: () => Promise<T>,
): Promise<T> {
  const reporter =
    params.requesterSessionKey && params.report
      ? { requesterSessionKey: params.requesterSessionKey, report: params.report, active: true }
      : undefined;
  try {
    return await reporters.run(reporter, run);
  } finally {
    if (reporter) {
      reporter.active = false;
    }
  }
}

export async function reportCreatedVisibleWorkSession(params: {
  requesterSessionKey: string;
  sessionKey: string;
  visibleSession?: Omit<VisibleWorkSession, "sessionKey">;
}): Promise<void> {
  const reporter = reporters.getStore();
  if (reporter?.active && reporter.requesterSessionKey === params.requesterSessionKey) {
    await reporter.report(
      params.visibleSession ? [{ sessionKey: params.sessionKey, ...params.visibleSession }] : [],
      { createdSessionKey: params.sessionKey },
    );
  }
}
