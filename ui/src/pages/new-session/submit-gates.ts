// New-session submit gate table: the single owner of every reason submission
// can be blocked. canSubmit, the Start tooltip, and blocked-Enter notices all
// derive from this walk, so a gate cannot block silently.
import { t } from "../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import {
  readSessionMethodAccess,
  type SessionMethodAccess,
} from "../../lib/session-method-access.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import type { SessionToolOverrides } from "../../lib/sessions/patch.ts";
import { sessionPlacementDispatchParams } from "../../lib/sessions/session-placement-startup.ts";
import type { ChatAttachmentReadLifecycle } from "../chat/components/chat-attachment-reads.ts";
import { isPastedTextAttachment } from "../chat/pasted-text-card.ts";
import * as catalog from "./catalog-target.ts";
import { isWorktreeNameValid, type NewSessionVisibility } from "./create-params.ts";
import type { DraftRepositoryState } from "./discovery.ts";
import type { DraftGatewayState } from "./draft-gateway-state.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import { resolveDraftSessionPlacement } from "./draft-session-placement.ts";
import type { DraftSubmissionSnapshot } from "./draft-submission-contract.ts";
import type {
  PendingSessionPlacementRecoveryState,
  SubmissionOutcomeReason,
} from "./session-placement-recovery-state.ts";
import { readNewSessionTerminalStartAccess } from "./terminal-start.ts";

registerModelControlsEnglish();
registerNewSessionSetupEnglish();

// Silent gates are the only submit blocks allowed to omit a visible reason:
// the busy Start button and an empty draft already explain themselves. Every
// other gate must carry a reason at the type level, so a new gate cannot
// silently eat an Enter press again.
type SilentSubmitGate = "submitting" | "empty-draft";
type ReasonedSubmitGate =
  | "preference-restore"
  | "model-setup"
  | "route-pending"
  | "model-unavailable"
  | "attachment-reads"
  | "outcome-unknown"
  | "disconnected"
  | "draft-unavailable"
  | "access"
  | "folder"
  | "placement-recovery"
  | "agents"
  | "agent-not-allowed"
  | "device"
  | "device-runtime"
  | "cloud"
  | "worktree-unavailable"
  | "worktree-name"
  | "terminal-capabilities"
  | "mentions-unsupported"
  | "terminal-folder";
export type NewSessionSubmitBlock =
  | { gate: SilentSubmitGate; reason?: undefined }
  | { gate: ReasonedSubmitGate; reason: string };

// These gates already render a persistent callout or status on the page; a blocked
// submit attempt must not duplicate that text as a second notice.
export const PAGE_RENDERED_GATES: ReadonlySet<string> = new Set([
  "attachment-reads",
  "outcome-unknown",
  "worktree-name",
]);

/** Why the folder's Git state is unknown; undefined once the probe settled on a verdict. */
export function repositoryIssueText(repository: DraftRepositoryState): string | undefined {
  switch (repository.kind) {
    case "forbidden":
      return repository.missingScope === "operator.admin"
        ? t("newSession.folderRequiresScope")
        : repository.missingScope === "operator.write"
          ? t("newSession.folderRequiresWrite")
          : repository.missingScope === "operator.read"
            ? t("newSession.folderRequiresRead")
            : t("newSession.gitCheckAccessDenied");
    case "unavailable":
      return t("newSession.gitCheckUnavailable");
    default:
      return undefined;
  }
}

export function readNewSessionSubmissionAccess(options: {
  gateway: Parameters<typeof readSessionMethodAccess>[0];
  place: DraftPlaceState;
  pendingPlacement: PendingSessionPlacementRecoveryState;
  hasInitialTurn: boolean;
  createParams: Record<string, unknown>;
}): SessionMethodAccess {
  const { gateway, place, pendingPlacement, hasInitialTurn, createParams } = options;
  const pendingPlacementActive = Boolean(pendingPlacement.sessionKey);
  const target = resolveDraftSessionPlacement(pendingPlacement, place);
  const remoteProject =
    !place.hostedEnvironment && !target && !hasInitialTurn ? place.browser.remoteProject : null;
  if (!pendingPlacementActive && remoteProject && !remoteProject.projectId) {
    const projectAccess = readSessionMethodAccess(gateway, {
      method: "projects.add",
      requiredScope: "operator.write",
    });
    if (!projectAccess.allowed) {
      return projectAccess;
    }
  }
  if (!target || !pendingPlacementActive || pendingPlacement.phase === "creating") {
    const createAccess = readSessionMethodAccess(gateway, {
      method: "sessions.create",
      params: createParams,
      sessionScope: true,
      missingScopeReasonKey:
        createParams.incognito === true
          ? "newSession.incognitoPermissionDenied"
          : createParams.permissionMode === "full"
            ? "newSession.fullAccessPermissionDenied"
            : "sessionsView.createPermissionDenied",
    });
    // Creation assigns ownership before its required first-turn handoff has a row.
    if (!createAccess.allowed || !target || (target.kind === "profile" && target.required)) {
      return createAccess;
    }
  }
  if (target.kind === "profile" && target.required) {
    return readSessionMethodAccess(gateway, { method: "chat.send", sessionScope: true });
  }
  return readSessionMethodAccess(gateway, {
    method: "sessions.dispatch",
    requiredScope: "operator.write",
    params: sessionPlacementDispatchParams({
      key: pendingPlacement.sessionKey,
      agentId: pendingPlacement.agentId || place.agentId,
      target,
    }),
  });
}

export function requiresNewSessionModelSetup(options: {
  snapshot: DraftSubmissionSnapshot;
  gateway: DraftGatewayState;
  place: DraftPlaceState;
  pendingPlacement: PendingSessionPlacementRecoveryState;
}): boolean {
  const { snapshot, gateway, place, pendingPlacement } = options;
  // Placement metadata decides where credentials live; do not flash Gateway
  // setup before the required worker policy is known. Submission remains gated.
  if (!gateway.placementPolicyReady) {
    return false;
  }
  return place.modelControl.requiresModelSetup({
    catalog:
      catalog.isTarget(snapshot.data) ||
      place.remotePlacement ||
      Boolean(pendingPlacement.sessionKey),
    connected: gateway.connected,
    selectedAgent: place.selectedAgent(),
  });
}

// Pasted-text cards submit as message text, so placements without file transfer accept them.
const uploadsFile = (attachment: ChatAttachment) => !isPastedTextAttachment(attachment);

// The flow consumes these gates; keep their read contract independent of its class.
type SubmitGateDraft = {
  readonly pendingPlacement: PendingSessionPlacementRecoveryState;
  readonly message: string;
  readonly submissionOutcomeUnknown: SubmissionOutcomeReason | null;
  readonly mentions: readonly HumanMention[];
  readonly visibility: NewSessionVisibility;
  readonly permissionMode?: SessionCreateParams["permissionMode"];
  readonly attachmentDraft: {
    readonly reads: Pick<ChatAttachmentReadLifecycle, "pendingReads" | "videoPreparationStatus">;
    readonly attachments: readonly ChatAttachment[];
  };
  readonly capabilities: { readonly toolOverrides: SessionToolOverrides | null };
  requiresModelSetup(): boolean;
  submissionAccess(): SessionMethodAccess;
};

export function resolveNewSessionSubmitBlock(
  gateway: DraftGatewayState,
  place: DraftPlaceState,
  draft: SubmitGateDraft,
  snapshot: DraftSubmissionSnapshot,
): NewSessionSubmitBlock | undefined {
  const kind = catalog.isTarget(snapshot.data) ? "terminal" : "session";
  const pendingPlacementActive = Boolean(draft.pendingPlacement.sessionKey);
  if (
    draft.mentions.length > 0 &&
    (kind === "terminal" ||
      draft.visibility === "incognito" ||
      draft.message.trimStart().startsWith("/"))
  ) {
    return { gate: "mentions-unsupported", reason: t("chat.mentions.unsupported") };
  }
  const restoringPreferences =
    gateway.preferenceLoading || (kind === "session" && place.modelControl.isRestoringPreference());
  if (restoringPreferences || !place.placementPreferenceReady) {
    return {
      gate: "preference-restore",
      reason: t(
        !restoringPreferences && place.savedProjectLookupFailed
          ? "newSession.savedProjectLookupFailed"
          : "newSession.restoringPreferences",
      ),
    };
  }
  const agents = snapshot.context?.agents.state;
  const rosterBlock = (): NewSessionSubmitBlock => ({
    gate: "agents",
    reason: t(
      agents?.agentsError
        ? "newSession.agentDefaultsUnavailable"
        : "newSession.loadingAgentDefaults",
    ),
  });
  if (kind === "session" && !gateway.placementPolicyReady) {
    // The policy arrives with the agent roster; a loaded roster leaves only a runner to wait for.
    return agents?.agentsList
      ? { gate: "cloud", reason: t("newSession.placementNotReady") }
      : rosterBlock();
  }
  if (
    kind === "session" &&
    gateway.requiredProfile &&
    !gateway.cloudProfiles.some((profile) => profile.id === gateway.requiredProfile)
  ) {
    return { gate: "cloud", reason: t("newSession.requiredWorkerUnavailable") };
  }
  if (kind === "session" && draft.requiresModelSetup()) {
    return { gate: "model-setup", reason: t("modelSetup.required.title") };
  }
  if (catalog.isRoutePending(snapshot.data, snapshot.context?.sessions)) {
    return { gate: "route-pending", reason: t("newSession.catalogUnavailable") };
  }
  if (draft.attachmentDraft.reads.pendingReads > 0) {
    return {
      gate: "attachment-reads",
      reason:
        draft.attachmentDraft.reads.videoPreparationStatus?.message ??
        t("newSession.readingAttachment"),
    };
  }
  if (!pendingPlacementActive && draft.submissionOutcomeUnknown) {
    return {
      gate: "outcome-unknown",
      reason: t(
        draft.submissionOutcomeUnknown === "gateway-changed"
          ? "newSession.createOutcomeUnknown"
          : "newSession.placementSetupInterrupted",
      ),
    };
  }
  const connection = snapshot.context?.gateway;
  const client =
    connection?.snapshot.phase === "connected" ? (connection.snapshot.client ?? null) : null;
  if (!connection || !client) {
    // Same string readSessionMethodAccess reports for its disconnected
    // cause; checked here so the gates below can rely on a live client.
    return { gate: "disconnected", reason: t("sessionsView.actionRequiresConnection") };
  }
  if (
    kind === "session" &&
    !pendingPlacementActive &&
    draft.visibility === "draft" &&
    connection.snapshot.hello?.policy?.allowedSessionVisibilities?.includes("draft") === false
  ) {
    return { gate: "draft-unavailable", reason: t("newSession.draftUnavailable") };
  }
  const access =
    kind === "terminal"
      ? readNewSessionTerminalStartAccess(connection.snapshot, place.worktree)
      : draft.submissionAccess();
  if (!access.allowed) {
    return { gate: "access", reason: access.reason };
  }
  if (kind === "terminal") {
    if (
      snapshot.context?.config.current.cliAgentsEnabled !== true ||
      !snapshot.context.config.current.terminalEnabled
    ) {
      return { gate: "terminal-capabilities", reason: t("newSession.terminalDisabled") };
    }
    if (
      !snapshot.data?.terminalHosts?.some((candidate) => candidate.hostId === place.terminalHostId)
    ) {
      return { gate: "device", reason: t("newSession.terminalHostUnavailable") };
    }
    if (draft.attachmentDraft.attachments.some(uploadsFile)) {
      return {
        gate: "terminal-capabilities",
        reason: t("newSession.terminalAttachmentsUnsupported"),
      };
    }
    if (place.remotePlacement || draft.pendingPlacement.sessionKey) {
      return { gate: "device", reason: t("newSession.terminalPlacementUnsupported") };
    }
    if (draft.capabilities.toolOverrides !== null) {
      return {
        gate: "terminal-capabilities",
        reason: t("newSession.terminalCapabilityOverridesUnsupported"),
      };
    }
  }
  if (place.suggestedCloudProfile.pending) {
    return { gate: "cloud", reason: t("newSession.placementNotReady") };
  }
  if (pendingPlacementActive) {
    const retryReady = Boolean(
      draft.pendingPlacement.retryAllowed &&
      client.recoveryScopeReady &&
      resolveDraftSessionPlacement(draft.pendingPlacement, place) &&
      draft.pendingPlacement.agentId &&
      draft.pendingPlacement.gatewayUrl === connection.connection.gatewayUrl &&
      draft.pendingPlacement.recoveryScope === client.recoveryScope,
    );
    // Recovery retries own the frozen request; the model and place gates
    // below intentionally do not apply to a restored placement draft.
    return retryReady
      ? emptyDraftBlock(draft, kind, pendingPlacementActive)
      : { gate: "placement-recovery", reason: t("newSession.placementNotReady") };
  }
  if (
    kind === "session" &&
    draft.permissionMode === "full" &&
    place.modelControl.fullAccessRequiresExplicitModel()
  ) {
    return { gate: "access", reason: t("chat.permissionControls.fullRequiresAntigravityModel") };
  }
  if (place.folderSubmissionBlocked()) {
    const checkoutReason = place.currentCheckoutUnavailableReason;
    return {
      gate: "folder",
      reason:
        (place.deviceFolder && place.deviceFolderRuntimeUnsupportedReason) ||
        (checkoutReason === t("newSession.checkoutProjectUnavailable")
          ? t("newSession.checkoutProjectUnavailableAction")
          : checkoutReason) ||
        t(
          place.deviceFolder
            ? place.deviceFolderAvailable
              ? "newSession.deviceFolderPathRequired"
              : "newSession.deviceFolderUnavailable"
            : "newSession.checkingPlace",
        ),
    };
  }
  if (place.deviceFolder && draft.attachmentDraft.attachments.some(uploadsFile)) {
    return { gate: "folder", reason: t("newSession.deviceFolderAttachmentsUnsupported") };
  }
  if (!agents?.agentsList) {
    return rosterBlock();
  }
  const placementTarget = resolveDraftSessionPlacement(draft.pendingPlacement, place);
  const cloudProfileId = placementTarget?.kind === "profile" ? placementTarget.profileId : "";
  const cloudProfile = gateway.cloudProfiles.find((profile) => profile.id === cloudProfileId);
  const modelUnavailableMessage =
    kind === "session" &&
    place.modelControl.modelSelectionBlockedReason(place.selectedAgent(), cloudProfile?.inference);
  if (modelUnavailableMessage) {
    return { gate: "model-unavailable", reason: modelUnavailableMessage };
  }
  if (place.agents().length === 0) {
    return { gate: "agents", reason: t("newSession.agentsUnavailable") };
  }
  if (!catalog.allowsSelectedAgent(snapshot.data, place.selectedAgent())) {
    return { gate: "agent-not-allowed", reason: t("newSession.catalogUnavailable") };
  }
  const devicePlacement = kind === "session" ? place.devicePlacement() : undefined;
  if (devicePlacement && !devicePlacement.ready) {
    return {
      gate: "device",
      reason: devicePlacement.disabledReason ?? t("newSession.nodeUnavailable"),
    };
  }
  const deviceRuntimeUnsupportedReason = place.modelControl.devicePlacementUnsupportedReason();
  if ((place.deviceId || place.autoDevice) && deviceRuntimeUnsupportedReason) {
    return { gate: "device-runtime", reason: deviceRuntimeUnsupportedReason };
  }
  if (
    placementTarget &&
    (!client.recoveryScope ||
      !client.recoveryScopeReady ||
      (cloudProfileId !== "" && gateway.cloudProfilesPending))
  ) {
    return { gate: "placement-recovery", reason: t("newSession.placementNotReady") };
  }
  const cloudRuntimeUnsupportedReason = () =>
    place.modelControl.cloudRuntimeUnsupportedReason(cloudProfile);
  if (
    cloudProfileId &&
    (!gateway.cloudProfilesReady || !cloudProfile || Boolean(cloudRuntimeUnsupportedReason()))
  ) {
    const reason = cloudRuntimeUnsupportedReason() ?? t("newSession.placementNotReady");
    return { gate: "cloud", reason };
  }
  if (place.worktree && !place.freshWorkspace && !place.worktreeAvailable()) {
    return {
      gate: "worktree-unavailable",
      reason:
        place.repository.kind === "checking"
          ? t("newSession.checkingGit")
          : place.remotePlacement && place.repository.kind !== "forbidden"
            ? t("newSession.remoteSourceUnavailable")
            : (repositoryIssueText(place.repository) ?? t("newSession.gitCheckUnavailable")),
    };
  }
  if (place.worktree && !place.freshWorkspace && !isWorktreeNameValid(place.worktreeName)) {
    return { gate: "worktree-name", reason: t("newSession.worktreeNameInvalid") };
  }
  if (
    kind === "terminal" &&
    !(place.folder.trim() || (!place.terminalOnNode && place.workspacePath()))
  ) {
    return { gate: "terminal-folder", reason: t("newSession.terminalNeedsFolder") };
  }
  return emptyDraftBlock(draft, kind, pendingPlacementActive);
}

// Last so an empty draft never masks a reasoned gate in the tooltip.
function emptyDraftBlock(
  draft: SubmitGateDraft,
  kind: "session" | "terminal",
  pendingPlacementActive: boolean,
): NewSessionSubmitBlock | undefined {
  if (kind !== "session") {
    return undefined;
  }
  const message = pendingPlacementActive ? draft.pendingPlacement.message : draft.message.trim();
  const hasAttachments = pendingPlacementActive
    ? Boolean(draft.pendingPlacement.attachments?.length)
    : draft.attachmentDraft.attachments.length > 0;
  return message || hasAttachments ? undefined : { gate: "empty-draft" };
}
