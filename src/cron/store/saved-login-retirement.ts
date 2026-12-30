import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as text } from "@openclaw/normalization-core/string-coerce";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { boundSessionParticipationSchema } from "../../config/sessions/session-participation-source.js";
import {
  pickScheduleLineage,
  type ScheduleLineage,
} from "../../gateway/openclaw-id/schedule-lineage.js";
import { createTrustedCronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import type { CronAccessSource } from "../types.js";

export const UNREADABLE_GUEST_ID = "unreadable";
export const GUEST_JOB_ERROR =
  "This automation is off because OpenClaw can’t tell what the guest who made it may do. An administrator can take it over on the Automations page, then turn it on.";
export const GUEST_CREATE_REFUSED =
  "Guests can’t create automations or make one run a command, script or system event. Ask the session’s owner or an administrator to do it.";
const id = UNREADABLE_GUEST_ID;
const UNREADABLE_GUEST_LIMIT = {
  kind: "send",
  profileId: id,
  sessionKey: `agent:${id}:${id}`,
  tools: [],
  permission: "read-only",
  source: { agentId: id, sessionId: id, lifecycleRevision: null, creatorProfileId: id, root: id },
};
const UNKNOWN_PERSON_ERROR =
  "This automation has no owner. Choose an owner on the Automations page, then turn it on.";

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
    ...(authority ? { lineage: pickScheduleLineage(authority as ScheduleLineage) } : {}), // SAFETY: an OpenClaw ID sign-in always saved a ScheduleLineage.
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
  const actor = isRecord(job.createdActor) ? job.createdActor : undefined;
  const ownerProfileId =
    text(job.ownerProfileId) ??
    (actor?.type === "human" && actor.source === "profile" ? text(actor.id) : undefined) ??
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
