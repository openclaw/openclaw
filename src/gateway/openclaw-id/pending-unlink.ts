import type {
  SignedStatement,
  StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import { createDiscoveryClient, DiscoveryRequestError } from "./discovery-client.js";
import { createJitteredBackoffTimer } from "./publication-retry.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

export type UnlinkSendOutcome =
  | { kind: "confirmed" }
  | { kind: "refused"; code: string }
  | { kind: "retry" };

export type PendingUnlinkParams = {
  current: () => StoredClaw | undefined;
  settle: (
    statement: SignedStatement<"ClawUnlink">,
    outcome: Exclude<UnlinkSendOutcome, { kind: "retry" }>,
  ) => Promise<void>;
  signer: () => Promise<StatementSigner>;
  log: Logger;
  fetchImpl?: typeof fetch;
  initialDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
};

function outcomeOf(error: unknown): UnlinkSendOutcome {
  if (!(error instanceof DiscoveryRequestError)) {
    return { kind: "retry" };
  }
  if (error.code === "unlinked") {
    return { kind: "confirmed" };
  }
  return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
    ? { kind: "refused", code: error.code }
    : { kind: "retry" };
}

export function createPendingUnlinkSender(params: PendingUnlinkParams) {
  let active = false;
  let inflight: { done: Promise<void>; signal: AbortSignal } | undefined;
  let lifetime = new AbortController();
  const flushing = new Set<string>();
  let retryAfterRun = false;
  const backoff = createJitteredBackoffTimer({
    initialDelayMs: params.initialDelayMs,
    maxDelayMs: params.maxDelayMs,
    random: params.random,
    onFire: () => void run(),
  });

  const retryLater = () => {
    if (!active) {
      return;
    }
    if (inflight) {
      retryAfterRun = true;
    } else {
      backoff.schedule();
    }
  };

  type Pending = NonNullable<StoredClaw["pending_unlinks"]>[number];

  const sendOne = async (pending: Pending, signal: AbortSignal): Promise<boolean> => {
    const label = `${pending.hostname} (claw ${pending.statement.body.claw_id})`;
    let outcome: UnlinkSendOutcome;
    try {
      await createDiscoveryClient({
        baseUrl: pending.discovery_url,
        signer: await params.signer(),
        signal,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      }).unlinkClaw(pending.statement);
      outcome = { kind: "confirmed" };
    } catch (error) {
      if (signal.aborted) {
        return false;
      }
      outcome = outcomeOf(error);
      if (outcome.kind === "retry") {
        params.log.warn(`openclaw-id: unlink of ${label} not sent yet: ${String(error)}`);
        return true;
      }
    }
    if (outcome.kind === "confirmed") {
      params.log.info(`openclaw-id: Discovery unlinked ${label}`);
    } else {
      params.log.warn(
        `openclaw-id: Discovery refused the unlink of ${label} (${outcome.code}); it is not sent again`,
      );
    }
    await params.settle(pending.statement, outcome);
    return false;
  };

  const sendAll = async (signal: AbortSignal): Promise<boolean> => {
    let retry = false;
    for (const pending of params.current()?.pending_unlinks ?? []) {
      if (signal.aborted) {
        return false;
      }
      if (pending.refused || flushing.has(pending.statement.sig)) {
        continue;
      }
      retry = (await sendOne(pending, signal)) || retry;
    }
    return retry;
  };

  const sendAllSafely = async (signal: AbortSignal): Promise<boolean> => {
    try {
      return await sendAll(signal);
    } catch (error) {
      params.log.warn(`openclaw-id: pending unlink failed: ${String(error)}`);
      return true;
    }
  };

  const run = (): Promise<void> => {
    if (!active) {
      return Promise.resolve();
    }
    if (inflight) {
      return inflight.signal.aborted ? inflight.done.then(run) : inflight.done;
    }
    backoff.cancel();
    const signal = lifetime.signal;
    const done = sendAllSafely(signal).then((retry) => {
      inflight = undefined;
      const again = retry || retryAfterRun;
      retryAfterRun = false;
      if (!active || signal.aborted) {
        return;
      }
      if (again) {
        backoff.schedule(true);
      } else {
        backoff.reset();
      }
    });
    inflight = { done, signal };
    return done;
  };

  const resume = (): Promise<void> => {
    if (active) {
      return inflight?.done ?? Promise.resolve();
    }
    active = true;
    backoff.reset();
    return run();
  };

  return {
    start: resume,
    async flush(statement: SignedStatement<"ClawUnlink">): Promise<void> {
      const pending = params
        .current()
        ?.pending_unlinks?.find((entry) => entry.statement.sig === statement.sig);
      if (!pending || pending.refused || flushing.has(statement.sig)) {
        void resume();
        return;
      }
      flushing.add(statement.sig);
      void resume();
      const signal = lifetime.signal;
      let again = true;
      try {
        again = (await sendOne(pending, signal)) || signal.aborted;
      } catch (error) {
        params.log.warn(`openclaw-id: pending unlink failed: ${String(error)}`);
      } finally {
        flushing.delete(statement.sig);
      }
      if (again) {
        retryLater();
      }
    },
    stop(): void {
      active = false;
      retryAfterRun = false;
      backoff.cancel();
      lifetime.abort();
      lifetime = new AbortController();
    },
  };
}
