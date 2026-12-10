import { randomUUID } from "node:crypto";
import type {
  PluginServiceSchedulerV1,
  PluginServiceSessionWorkContextV1,
  PluginServiceSessionWorkV1,
} from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { ApprovalNotifier } from "./autofill-approval-notice.js";
import type { AutofillConnectCards } from "./autofill-connect-cards.js";
import type { AutofillAuthority, AutofillWork } from "./autofill-contract.js";
import { autofillClock } from "./autofill-poll.js";
import { AutofillError } from "./autofill-relay.js";
import type { AutofillService } from "./autofill-service.js";

/** A chat connect card's admission and click. The consent's relay key never leaves memory. */
export type ConnectCheck = {
  work: AutofillWork;
  scope: string;
  openedAt?: number;
  retries?: number;
};
type ConnectStore = Pick<
  PluginStateKeyedStore<ConnectCheck, 2>,
  "lookup" | "register" | "delete" | "entries"
>;
type Target = PluginServiceSessionWorkContextV1["target"];
type Outcome = "done" | "ended" | "stopped" | { retryAfterMs: number };

// Pickup failures worth retrying within the consent window; fixed codes, no upstream text.
const transientPickupErrors = new Set(["networkError"]);
const maxDeferrals = 12;
const connectRetentionMs = 1_200_000;

/**
 * Service-owned approval and connect checkers. The plugin owns job state, wakes, the
 * startup scan and publication; each run borrows freshly reauthorized host session work.
 */
export class AutofillChecks {
  private readonly connecting = new Set<string>();

  constructor(
    private readonly options: {
      scheduler: PluginServiceSchedulerV1;
      sessionWork: PluginServiceSessionWorkV1;
      service: AutofillService;
      cards: AutofillConnectCards;
      notifier: ApprovalNotifier;
      connects: ConnectStore;
      warn(message: string): void;
    },
  ) {}

  /** Admit inside the live tool invocation, before any external 1Password request. */
  async admit(
    kind: "approval" | "connect",
    target: { agentId: string; sessionKey: string; sessionId: string },
  ): Promise<AutofillWork> {
    const id = `${kind}:${randomUUID()}`;
    let admission: Awaited<ReturnType<PluginServiceSessionWorkV1["admit"]>>;
    try {
      admission = await this.options.sessionWork.admit({
        id,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        toolName: "onepassword_autofill",
      });
    } catch {
      throw new AutofillError("sessionAdmissionRefused");
    }
    if (admission.target.sessionId !== target.sessionId) {
      throw new AutofillError("requesterChanged");
    }
    return { id, recoverable: admission.recoverable };
  }

  /** Resume opened approvals; end connects whose in-memory relay key the restart dropped. */
  async recover(): Promise<void> {
    for (const id of await this.options.service.checkingRequests()) {
      this.scheduleApproval(id);
    }
    for (const { key, value } of await this.options.connects.entries()) {
      this.options.scheduler.signal.throwIfAborted();
      this.options.cards.interrupted(key, value.scope);
      if (value.openedAt !== undefined && value.work.recoverable) {
        this.schedule(`connect-interrupted:${key}`, 0, () => this.connectInterrupted(key));
      } else {
        await this.options.connects.delete(key);
      }
    }
  }

  scheduleApproval(id: string, delayMs = 0): void {
    this.schedule(`approval:${id}`, delayMs, () => this.approvalWake(id));
  }

  /** Record a chat connect card's admission, keyed by its relay consent session. */
  async trackConnect(sessionId: string, scope: string, work: AutofillWork): Promise<void> {
    await this.options.connects.register(sessionId, { work, scope }, { ttlMs: connectRetentionMs });
  }

  /** Start the checker for a clicked card. False when its source cannot be resumed. */
  async openConnect(sessionId: string, scope: string): Promise<boolean> {
    const row = await this.options.connects.lookup(sessionId);
    if (!row || row.scope !== scope || !row.work.recoverable || this.connecting.has(sessionId)) {
      return false;
    }
    this.connecting.add(sessionId);
    try {
      await this.options.connects.register(
        sessionId,
        { ...row, openedAt: this.options.scheduler.now() },
        { ttlMs: connectRetentionMs },
      );
      this.schedule(`connect:${sessionId}`, 0, () => this.connectWake(sessionId));
    } catch (error) {
      this.connecting.delete(sessionId);
      throw error;
    }
    return true;
  }

  private schedule(id: string, delayMs: number, run: () => Promise<void>): void {
    if (!this.options.scheduler.signal.aborted) {
      this.options.scheduler.schedule({ id, delayMs, run });
    }
  }

  private assertService = () => this.options.scheduler.signal.throwIfAborted();

  /** Borrow current session work for one run. Saved ids and scopes only locate the work. */
  private async run(
    workId: string,
    scope: string,
    work: (authority: AutofillAuthority, target: Target) => Promise<void>,
  ): Promise<Outcome> {
    try {
      const outcome = await this.options.sessionWork.run(workId, async (current) => {
        const authority: AutofillAuthority = {
          signal: current.signal,
          assertCurrent() {
            current.assertCurrent();
            if (JSON.stringify([current.target.sessionKey, current.target.sessionId]) !== scope) {
              throw new AutofillError("requesterChanged");
            }
          },
        };
        authority.assertCurrent();
        await work(authority, current.target);
        authority.assertCurrent();
      });
      if (outcome.status === "completed") {
        return "done";
      }
      return outcome.retryAfterMs === undefined ? "ended" : { retryAfterMs: outcome.retryAfterMs };
    } catch (error) {
      if (this.options.scheduler.signal.aborted) {
        return "stopped";
      }
      // Fixed codes end the check. A closed borrow may reopen; status reads and
      // idempotent notices are safe to repeat within the bound.
      return error instanceof AutofillError ? "ended" : { retryAfterMs: 5000 };
    }
  }

  private async approvalWake(id: string): Promise<void> {
    const record = await this.options.service.storedRequest(id);
    if (!record?.checking || !record.work?.recoverable) {
      return;
    }
    const outcome = await this.run(record.work.id, record.scope, async (authority, target) => {
      const result = await this.options.service.resumeCheck(id, record.scope, authority);
      authority.assertCurrent();
      if (result.state === "pending") {
        return;
      }
      const resume = await this.options.notifier.capture(target);
      authority.assertCurrent();
      await this.options.notifier.notify(resume, result);
    });
    if (outcome === "stopped") {
      return;
    }
    if (typeof outcome === "object") {
      const deferrals = await this.options.service.deferCheck(id, this.assertService);
      if (deferrals !== undefined && deferrals <= maxDeferrals) {
        this.scheduleApproval(id, outcome.retryAfterMs);
        return;
      }
    }
    await this.options.service.finishCheck(id, outcome !== "done", this.assertService);
  }

  private async connectWake(sessionId: string): Promise<void> {
    const row = await this.options.connects.lookup(sessionId);
    if (!row?.openedAt) {
      this.connecting.delete(sessionId);
      return;
    }
    const outcome = await this.run(row.work.id, row.scope, (authority, target) =>
      this.pollConnect(sessionId, row.scope, authority, target),
    );
    if (
      outcome === "stopped" ||
      (await this.deferConnect(sessionId, row, outcome, "connect", () =>
        this.connectWake(sessionId),
      ))
    ) {
      return;
    }
    if (outcome !== "done") {
      this.options.cards.stopped(sessionId);
    }
    this.connecting.delete(sessionId);
    await this.options.connects.delete(sessionId);
  }

  /** Same cadence as the CLI. Stop when another caller settled the consent or it expired. */
  private async pollConnect(
    sessionId: string,
    scope: string,
    checker: AutofillAuthority,
    target: Target,
  ): Promise<void> {
    const { cards, service, notifier } = this.options;
    const view = () => cards.snapshot(sessionId, scope, service.consentSession(sessionId, checker));
    while (view().state === "pending") {
      let result: Awaited<ReturnType<AutofillService["pickup"]>>;
      try {
        result = await cards.pickup(sessionId, () => service.pickup(sessionId, checker));
      } catch (error) {
        if (error instanceof AutofillError && error.code === "rateLimited") {
          await autofillClock.sleep(60_000, checker.signal);
          continue;
        }
        // A relay or network blip is not a consent outcome; keep checking until expiry.
        if (error instanceof AutofillError && transientPickupErrors.has(error.code)) {
          await autofillClock.sleep(5_000, checker.signal);
          continue;
        }
        this.options.warn(
          `1Password connect check stopped: ${
            error instanceof AutofillError ? error.code : "unexpected error"
          }`,
        );
        // Lost authority stays quiet; an authorized stopped check must be visible.
        checker.assertCurrent();
        cards.stopped(sessionId);
        const settled = view();
        if (settled.state === "failed") {
          const resume = await notifier.capture(target);
          checker.assertCurrent();
          await notifier.notifyConnect(resume, { sessionId, state: "failed", code: settled.code });
        }
        return;
      }
      checker.assertCurrent();
      if (result.state !== "pending") {
        const resume = await notifier.capture(target);
        checker.assertCurrent();
        await notifier.notifyConnect(resume, {
          sessionId,
          state: result.state === "connected" ? "connected" : "failed",
        });
        return;
      }
      await autofillClock.sleep(2000, checker.signal);
    }
  }

  private async connectInterrupted(sessionId: string): Promise<void> {
    const row = await this.options.connects.lookup(sessionId);
    if (!row) {
      return;
    }
    const outcome = await this.run(row.work.id, row.scope, async (authority, target) => {
      const resume = await this.options.notifier.capture(target);
      authority.assertCurrent();
      await this.options.notifier.notifyConnect(resume, {
        sessionId,
        state: "failed",
        code: "connectInterrupted",
      });
    });
    if (
      outcome === "stopped" ||
      (await this.deferConnect(sessionId, row, outcome, "connect-interrupted", () =>
        this.connectInterrupted(sessionId),
      ))
    ) {
      return;
    }
    await this.options.connects.delete(sessionId);
  }

  /** Reschedule a temporarily unavailable connect run; false once its bound is spent. */
  private async deferConnect(
    sessionId: string,
    row: ConnectCheck,
    outcome: Outcome,
    job: string,
    wake: () => Promise<void>,
  ): Promise<boolean> {
    if (typeof outcome !== "object" || (row.retries ?? 0) >= maxDeferrals) {
      return false;
    }
    await this.options.connects.register(
      sessionId,
      { ...row, retries: (row.retries ?? 0) + 1 },
      { ttlMs: connectRetentionMs },
    );
    this.schedule(`${job}:${sessionId}`, outcome.retryAfterMs, wake);
    return true;
  }
}
