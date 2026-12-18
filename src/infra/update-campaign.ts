import { randomUUID } from "node:crypto";
import type { UpdateScheduleState } from "../../packages/gateway-protocol/src/index.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import {
  createGatewayActiveWorkSnapshot,
  type GatewayActiveWorkInspectors,
} from "./gateway-active-work.js";
import type { GatewayScheduler, GatewayScheduledJob } from "./gateway-scheduler.js";
import type { TrackedDevUpdateTarget } from "./update-dev-target.js";
import type { UpdateRunRecord } from "./update-run-record.js";

const CAMPAIGN_FORCE_DELAY_MS = 15 * 60_000;
const CAMPAIGN_COUNTDOWN_MS = 60_000;
const CAMPAIGN_HOLD_MS = 60 * 60_000;
const CAMPAIGN_POLL_MS = 5_000;

type UpdateCampaignState = NonNullable<UpdateScheduleState["campaign"]>;
type UpdateCampaignTarget = NonNullable<UpdateScheduleState["target"]>;

type UpdateCampaignAdoptionResult =
  | { status: "absent" }
  | { status: "applying" }
  | { status: "mismatch" }
  | { status: "adopted"; campaignId: string; target: UpdateCampaignTarget };

type UpdateCampaignAnnouncement = {
  target: UpdateCampaignTarget;
  inspect?: Partial<GatewayActiveWorkInspectors>;
  apply: (context: {
    forced: boolean;
    target: UpdateCampaignTarget;
  }) => Promise<"handoff" | "applied" | "failed">;
  canStart?: () => boolean;
  forceDelayMs?: number | ((nowMs: number) => number);
  onChange: (campaign: UpdateCampaignState | undefined) => void;
};

function sameTarget(a: UpdateCampaignTarget, b: UpdateCampaignTarget): boolean {
  if (a.kind === "package" && b.kind === "package") {
    return a.version === b.version;
  }
  return (
    a.kind === "git" &&
    b.kind === "git" &&
    a.upstreamRef === b.upstreamRef &&
    a.upstreamSha === b.upstreamSha &&
    a.commitsBehind === b.commitsBehind
  );
}

const resolveForceDelayMs = (d: UpdateCampaignAnnouncement["forceDelayMs"], nowMs: number) =>
  typeof d === "function" ? d(nowMs) : d;

export class UpdateCampaignController {
  private campaign: UpdateCampaignState | undefined;
  private target: UpdateCampaignTarget | undefined;
  private announcement: UpdateCampaignAnnouncement | undefined;
  private job: GatewayScheduledJob | undefined;
  private runId: string | undefined;
  private held = false;

  constructor(private readonly scheduler: GatewayScheduler) {}

  getState(): UpdateCampaignState | undefined {
    return this.campaign;
  }

  reconcileTarget(target: UpdateCampaignTarget): boolean {
    if (this.campaign?.state === "applying") {
      return false;
    }
    if (this.target && !sameTarget(this.target, target)) {
      this.clear();
    }
    return true;
  }

  refreshGitTarget(target: Extract<UpdateCampaignTarget, { kind: "git" }>): boolean {
    if (this.campaign?.state === "applying") {
      return false;
    }
    const announcement = this.announcement;
    if (announcement?.target.kind === "git") {
      this.announce({ ...announcement, target });
    } else {
      this.reconcileTarget(target);
    }
    return true;
  }

  announce(announcement: UpdateCampaignAnnouncement): void {
    if (!this.reconcileTarget(announcement.target)) {
      return;
    }
    if (this.target && this.campaign && sameTarget(this.target, announcement.target)) {
      this.announcement = announcement;
      this.reconcile();
      return;
    }

    if (announcement.canStart?.() === false) {
      return;
    }

    this.cancelJob();
    this.held = false;
    this.target = announcement.target;
    this.announcement = announcement;
    const now = this.scheduler.now();
    this.campaign = {
      id: randomUUID(),
      state: "waiting-for-idle",
      announcedAtMs: now,
      forceAtMs:
        now +
        Math.max(
          CAMPAIGN_FORCE_DELAY_MS,
          resolveForceDelayMs(announcement.forceDelayMs, now) ?? CAMPAIGN_FORCE_DELAY_MS,
        ),
      updatedAtMs: now,
    };
    announcement.onChange(this.campaign);
    this.reconcile();
  }

  clear(): void {
    const onChange = this.announcement?.onChange;
    const hadCampaign = this.campaign !== undefined;
    this.cancelJob();
    this.campaign = undefined;
    this.runId = undefined;
    this.target = undefined;
    this.announcement = undefined;
    this.held = false;
    if (hadCampaign) {
      onChange?.(undefined);
    }
  }

  getRunId(): string | undefined {
    return this.runId;
  }

  bindRun(campaignId: string, runId: string): void {
    if (this.campaign?.state === "applying" && this.campaign.id === campaignId) {
      this.runId = runId;
    }
  }

  reconcileRun(run: UpdateRunRecord | undefined): void {
    if (
      this.campaign?.state === "applying" &&
      run?.origin?.campaignId === this.campaign.id &&
      run.status !== "running" &&
      run.phase === "finished"
    ) {
      this.clear();
    }
  }

  adopt(expectedTarget?: TrackedDevUpdateTarget): UpdateCampaignAdoptionResult {
    const campaign = this.campaign;
    const target = this.target;
    if (!campaign || !target) {
      return { status: "absent" };
    }
    if (campaign.state === "applying") {
      return { status: "applying" };
    }
    if (
      expectedTarget &&
      (target.kind !== "git" ||
        target.upstreamRef !== expectedTarget.upstreamRef ||
        target.upstreamSha !== expectedTarget.upstreamSha)
    ) {
      return { status: "mismatch" };
    }
    this.beginApplying(false, false);
    return { status: "adopted", campaignId: campaign.id, target: { ...target } };
  }

  hold(durationMs = CAMPAIGN_HOLD_MS): boolean {
    const campaign = this.campaign;
    if (!campaign || campaign.state === "applying" || this.held) {
      return false;
    }
    this.cancelJob();
    this.held = true;
    const now = this.scheduler.now();
    const holdUntilMs = now + durationMs;
    this.transition({
      id: campaign.id,
      state: "waiting-for-idle",
      announcedAtMs: campaign.announcedAtMs,
      holdUntilMs,
      forceAtMs: Math.max(campaign.forceAtMs, holdUntilMs + CAMPAIGN_FORCE_DELAY_MS),
      updatedAtMs: now,
    });
    this.scheduleNext();
    return true;
  }

  private reconcile(): void {
    const campaign = this.campaign;
    const announcement = this.announcement;
    if (!campaign || !announcement || campaign.state === "applying") {
      return;
    }

    this.cancelJob();
    const now = this.scheduler.now();
    if (campaign.holdUntilMs !== undefined && now < campaign.holdUntilMs) {
      this.scheduleNext();
      return;
    }
    if (now >= campaign.forceAtMs) {
      this.beginApplying(true, true);
      return;
    }

    const resetOnBusy =
      (resolveForceDelayMs(announcement.forceDelayMs, campaign.announcedAtMs) ?? 0) >
      CAMPAIGN_FORCE_DELAY_MS;
    if (campaign.state === "waiting-for-idle" || resetOnBusy) {
      let idle = false;
      try {
        idle = createGatewayActiveWorkSnapshot(announcement.inspect, {
          ignoreTerminalSessions: true,
        }).idle;
      } catch {}
      if (!idle) {
        if (campaign.state === "countdown") {
          const { applyAtMs: _applyAtMs, ...rest } = campaign;
          this.transition({ ...rest, state: "waiting-for-idle", updatedAtMs: now });
        }
        this.scheduleNext();
        return;
      }
    }
    if (campaign.state === "waiting-for-idle") {
      this.transition({
        id: campaign.id,
        state: "countdown",
        announcedAtMs: campaign.announcedAtMs,
        applyAtMs: now + CAMPAIGN_COUNTDOWN_MS,
        ...(campaign.holdUntilMs === undefined ? {} : { holdUntilMs: campaign.holdUntilMs }),
        forceAtMs: campaign.forceAtMs,
        updatedAtMs: now,
      });
      this.scheduleNext();
      return;
    }

    if (campaign.applyAtMs !== undefined && now >= campaign.applyAtMs) {
      this.beginApplying(false, true);
      return;
    }
    this.scheduleNext();
  }

  private transition(next: UpdateCampaignState): void {
    const current = this.campaign;
    const unchanged =
      current?.state === next.state &&
      current.applyAtMs === next.applyAtMs &&
      current.holdUntilMs === next.holdUntilMs &&
      current.forceAtMs === next.forceAtMs;
    if (unchanged) {
      return;
    }
    this.campaign = next;
    this.announcement?.onChange(next);
  }

  private beginApplying(forced: boolean, runApply: boolean): void {
    const campaign = this.campaign;
    const announcement = this.announcement;
    if (!campaign || !announcement) {
      return;
    }
    this.cancelJob();
    const now = this.scheduler.now();
    this.transition({
      id: campaign.id,
      state: "applying",
      announcedAtMs: campaign.announcedAtMs,
      ...(campaign.holdUntilMs === undefined ? {} : { holdUntilMs: campaign.holdUntilMs }),
      forceAtMs: campaign.forceAtMs,
      updatedAtMs: now,
    });
    if (runApply) {
      const clearIfCurrent = () => {
        if (this.campaign?.id === campaign.id) {
          this.clear();
        }
      };
      void trackAsyncWork(() => announcement.apply({ forced, target: announcement.target })).then(
        (outcome) => {
          if (outcome === "failed") {
            clearIfCurrent();
          }
        },
        clearIfCurrent,
      );
    }
  }

  private scheduleNext(): void {
    const campaign = this.campaign;
    if (!campaign || campaign.state === "applying") {
      return;
    }
    const now = this.scheduler.now();
    const holdBoundaryMs =
      campaign.holdUntilMs !== undefined && campaign.holdUntilMs > now
        ? campaign.holdUntilMs
        : Number.POSITIVE_INFINITY;
    const nextBoundaryMs = Math.min(
      campaign.forceAtMs,
      campaign.applyAtMs ?? Number.POSITIVE_INFINITY,
      holdBoundaryMs,
    );
    this.job = this.scheduler.schedule({
      id: "update.campaign",
      ...(nextBoundaryMs <= now + CAMPAIGN_POLL_MS
        ? { atMs: nextBoundaryMs }
        : { delayMs: CAMPAIGN_POLL_MS }),
      run: () => this.reconcile(),
    });
  }

  private cancelJob(): void {
    this.job?.cancel();
    this.job = undefined;
  }
}
