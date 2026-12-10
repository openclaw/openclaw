import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";

export type DeferredHookAction = "wake" | "agent";

/** Internal Hook adapter; the public Cron facade retains its existing wake contract. */
export type DeferredHookWake = (opts: {
  hookAction: DeferredHookAction;
  text: string;
  agentId: string;
  expectedTarget?: SessionEventTarget;
  createIfMissing?: true;
  commitGuard: () => void;
}) => Promise<{ ok: true; eventOutcome: "queued" | "coalesced" } | { ok: false; reason?: string }>;
