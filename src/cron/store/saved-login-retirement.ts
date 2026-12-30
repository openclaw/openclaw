import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { boundSessionParticipationSchema } from "../../config/sessions/session-participation-source.js";
import {
  pickScheduleLineage,
  type ScheduleLineage,
} from "../../gateway/openclaw-id/schedule-lineage.js";
import { GUEST_JOB_ERROR, UNREADABLE_GUEST_ID as id } from "../human-owner.js";
import { createTrustedCronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import type { CronAccessSource } from "../types.js";

const UNREADABLE_GUEST_LIMIT = {
  kind: "send",
  profileId: id,
  sessionKey: `agent:main:${id}`,
  tools: [],
  permission: "read-only",
  source: { agentId: "main", sessionId: id, lifecycleRevision: null, creatorProfileId: id, root: id },
};
const UNKNOWN_PERSON_ERROR =
  "This automation has no owner. Choose an owner on the Automations page, then turn it on.";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function humanProfileId(actor: unknown): string | undefined {
  return isRecord(actor) && actor.type === "human" && actor.source === "profile"
    ? text(actor.id)
    : undefined;
}

function savedSnapshot(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (isRecord(value.source)) {
    return savedSnapshot(value.source);
  }
  return isRecord(value.snapshot) ? value.snapshot : value;
}

function savedAccessSource(
  snapshots: readonly Record<string, unknown>[],
  streamSource: unknown,
  watcherOnly: boolean,
): CronAccessSource {
  const principals = snapshots.map((snapshot) => snapshot.openclawIdPrincipal).filter(isRecord);
  const authority = principals.map((principal) => principal.authority).find(isRecord);
  const tunnel = snapshots.some(
    ({ authPolicy }) =>
      isRecord(authPolicy) &&
      isRecord(authPolicy.browserOrigin) &&
      Boolean(authPolicy.browserOrigin.openclawIdTunnel),
  );
  const sender =
    isRecord(streamSource) && streamSource.kind === "channel-owner" && isRecord(streamSource.sender)
      ? streamSource.sender
      : undefined;
  const channel = text(sender?.channelId);
  const senderId = text(sender?.senderId);
  const accountId = text(sender?.accountId);
  return {
    kind: authority || tunnel ? "openclaw-id" : "gateway",
    ...(authority ? { lineage: pickScheduleLineage(authority as ScheduleLineage) } : {}),
    ...(watcherOnly
      ? {
          watcher:
            channel && senderId && accountId
              ? { version: 1 as const, channel, accountId, senderId }
              : ("owner" as const),
        }
      : {}),
  };
}

export function retireSavedCronLogin(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  disabledError?: string;
} {
  const {
    operatorSource,
    streamOperatorSource,
    requiresOperatorSource,
    ownerTransferPending,
    useTransferredOwnerAccount,
    ...job
  } = config;
  const payload = isRecord(job.payload) ? job.payload : undefined;
  const sandbox = isRecord(job.streamSandbox) ? job.streamSandbox : undefined;
  const {
    operatorSource: sandboxSource,
    operator: sandboxOperator,
    ...streamSandbox
  } = sandbox ?? {};
  const saved = [operatorSource, streamOperatorSource, sandboxSource, sandboxOperator];
  if (
    [...saved, requiresOperatorSource, useTransferredOwnerAccount].every(
      (value) => value === undefined,
    ) &&
    payload?.kind !== "operatorScript"
  ) {
    return { config };
  }
  const snapshots = saved.map(savedSnapshot).filter((value) => value !== undefined);
  const ownerProfileId =
    text(job.ownerProfileId) ??
    humanProfileId(job.createdActor) ??
    snapshots.map((snapshot) => text(snapshot.profileId)).find(Boolean);
  const provenance = isRecord(job.toolsAllowProvenance) ? job.toolsAllowProvenance : undefined;
  const origin = isRecord(provenance?.callerOrigin) ? provenance.callerOrigin : undefined;
  const dashboardOrigin =
    provenance !== undefined &&
    snapshots.some((snapshot) => snapshot.sourceIngress === "control-ui") &&
    (!origin || origin.kind === "unknown" || origin.channel === "webchat");
  const scopeLimit = snapshots
    .map(({ scopes }) => scopes)
    .find((scopes) => Array.isArray(scopes) && !scopes.includes("operator.admin"));
  const signedScript = requiresOperatorSource || payload?.kind === "operatorScript";
  const acceptedTransfer =
    !["agentTurn", "systemEvent"].includes(String(payload?.kind)) &&
    savedSnapshot(operatorSource)?.profileId === ownerProfileId;
  const accessSource =
    snapshots.length || signedScript
      ? savedAccessSource(
          snapshots,
          streamOperatorSource,
          !signedScript && operatorSource === undefined,
        )
      : undefined;
  const toolsAllow = Array.isArray(payload?.toolsAllow) ? payload.toolsAllow : ["*"];
  const trustedScript =
    signedScript &&
    operatorSource !== undefined &&
    !scopeLimit &&
    isRuntimeToolAllowed("message", toolsAllow);
  const savedGuestLimit = snapshots.find(
    (snapshot) => snapshot.participationCeiling !== undefined,
  )?.participationCeiling;
  const guestLimit =
    savedGuestLimit !== undefined &&
    ["agentTurn", "accessAgentTurn", "script", "operatorScript"].includes(String(payload?.kind))
      ? (boundSessionParticipationSchema.safeParse(signedScript ? undefined : savedGuestLimit)
          .data ?? UNREADABLE_GUEST_LIMIT)
      : undefined;
  const disabledError =
    savedGuestLimit !== undefined && (!guestLimit || guestLimit === UNREADABLE_GUEST_LIMIT)
      ? GUEST_JOB_ERROR
      : !ownerProfileId &&
          provenance?.channelRequester === undefined &&
          typeof accessSource?.watcher !== "object"
        ? UNKNOWN_PERSON_ERROR
        : undefined;
  return {
    config: {
      ...job,
      ...(sandbox ? { streamSandbox } : {}),
      ...(payload?.kind === "operatorScript" ? { payload: { ...payload, kind: "script" } } : {}),
      ...(ownerProfileId ? { ownerProfileId } : {}),
      ...(scopeLimit ? { scopeLimit } : {}),
      ...(accessSource ? { accessSource } : {}),
      ...(guestLimit ? { guestLimit } : {}),
      ...(ownerTransferPending && !useTransferredOwnerAccount && !acceptedTransfer
        ? { ownerTransferPending: true }
        : {}),
      ...(dashboardOrigin
        ? { toolsAllowProvenance: { ...provenance, callerOrigin: { kind: "control-ui" } } }
        : {}),
      ...(trustedScript
        ? {
            payload: { ...payload, kind: "script", toolsAllow },
            scheduledToolPolicy: createTrustedCronScheduledToolPolicy(),
            toolsAllowProvenance: undefined,
            accessSource: { ...accessSource, ownerScript: true },
          }
        : {}),
      ...(disabledError ? { enabled: false } : {}),
    },
    ...(disabledError ? { disabledError } : {}),
  };
}
