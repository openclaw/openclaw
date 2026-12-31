import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { CronJob } from "../../packages/gateway-protocol/src/schema/cron.types.js";

export type CronAgentScope = {
  agentId?: string | null;
  sessionKey?: string | null;
};

export type QuarantinedCronConfigJob = {
  sourceIndex: number;
  reason: string;
  job?: Record<string, unknown>;
  raw?: unknown;
  state?: Record<string, unknown>;
  updatedAtMs?: number;
  scheduleIdentity?: string;
};

export type CronQuarantinedJob = QuarantinedCronConfigJob & { quarantinedAtMs: number };

export type CronPacing = SchemaContract<NonNullable<CronJob["pacing"]>>;

export type CronActiveHours = {
  start: string;
  end: string;
  timezone?: string;
};

export type CronJobBase<TSchedule, TSessionTarget, TWakeMode, TPayload, TDelivery, TFailureAlert> =
  {
    id: string;
    agentId?: string;
    sessionKey?: string;
    name: string;
    description?: string;
    enabled: boolean;
    lifetime?: "temporary" | "lasting";
    /**
     * Archiving or deleting the creating conversation neither pauses nor retires the
     * job; it then runs detached, keeping its recorded requester check.
     */
    outliveConversation?: boolean;
    deleteAfterRun?: boolean;
    createdAtMs: number;
    updatedAtMs: number;
    schedule: TSchedule;
    pacing?: CronPacing;
    activeHours?: CronActiveHours;
    idleOnly?: boolean;
    cyberAccessProgram?: CronJob["cyberAccessProgram"];
    sessionTarget: TSessionTarget;
    /** @deprecated The schedule controls job timing. Both values are kept for compatibility. */
    wakeMode: TWakeMode;
    payload: TPayload;
    delivery?: TDelivery;
    failureAlert?: TFailureAlert;
  };
