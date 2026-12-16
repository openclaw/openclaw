import type { SessionsPatchParams } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewaySessionRow, SessionsPatchResult } from "../../api/types.ts";

export type { SessionToolOverrides } from "../../../../packages/gateway-protocol/src/index.js";

export type SessionPatch = Pick<
  SessionsPatchParams,
  | "sandboxMode"
  | "nativeRuntimeConsent"
  | "expectedNativeRuntimeConsent"
  | "expectedSandboxMode"
  | "expectedPermissionMode"
  | "expectedLifecycleRevision"
  | "expectedSidebarParentKey"
  | "expectedSidebarRoot"
  | "expectedArchived"
  | "expectedCategory"
  | "label"
  | "icon"
  | "color"
  | "category"
  | "boardFace"
  | "boardPresentation"
  | "model"
  | "agentRuntime"
  | "contextWindow"
  | "thinkingLevel"
  | "fastMode"
  | "cyberAccessProgram"
  | "verboseLevel"
  | "reasoningLevel"
  | "responseUsage"
  | "permissionMode"
  | "toolOverrides"
  | "communication"
  | "archived"
  | "pinned"
  | "sidebarRoot"
  | "sidebarParentKey"
  | "snoozedUntil"
  | "unread"
>;

export function expectedPlacement(
  row: Pick<
    GatewaySessionRow,
    "sidebarRoot" | "sidebarParentHidden" | "sidebarParentKey" | "updatedAt" | "category"
  >,
) {
  return {
    expectedSidebarRoot: row.sidebarRoot === true,
    expectedSidebarParentKey:
      row.sidebarParentHidden && row.updatedAt != null
        ? { hiddenAt: row.updatedAt }
        : (row.sidebarParentKey ?? null),
    expectedCategory: row.category ?? null,
  };
}

export function expectedSessionPlacement(
  row: Parameters<typeof expectedPlacement>[0] & Pick<GatewaySessionRow, "archived">,
) {
  return { ...expectedPlacement(row), expectedArchived: row.archived === true };
}

export type SessionPatchOptions = {
  agentId?: string;
  expectedSessionId?: string;
  previewSidebarRoot?: true;
  expectedMarkedUnreadAt?: number | null;
  ownsModelOverride?: () => boolean;
  waitFor?: Promise<unknown>;
  predecessorReceipt?: {
    read: () => SessionPatchResult | null;
    subscribe: (onConfirmed: () => void) => () => void;
  };
  onConfirmed?: (result: SessionPatchResult) => void;
  onDeferredSettled?: () => void;
  onRejected?: (error: unknown) => void;
  canDispatch?: () => boolean;
  deferListRefresh?: boolean;
};

export type SessionPatchResult = SessionsPatchResult & { listRefreshError?: string };
export type SessionPatchOutcome = SessionPatchResult | { queued: true };

export function changesSessionPlacement(patch: SessionPatch) {
  return (
    patch.category !== undefined ||
    patch.sidebarParentKey !== undefined ||
    patch.sidebarRoot !== undefined
  );
}

export function isPlacementExpectation(field: string) {
  return (
    field === "expectedSidebarRoot" ||
    field === "expectedSidebarParentKey" ||
    field === "expectedArchived" ||
    field === "expectedCategory"
  );
}

export function isSessionDeferredPatch(patch: Record<string, unknown>): boolean {
  const fields = Object.keys(patch);
  return (
    (fields.length === 1 && typeof patch.archived === "boolean") ||
    (fields.length > 0 &&
      fields.every(
        (field) =>
          field === "label" ||
          field === "icon" ||
          field === "color" ||
          field === "category" ||
          (patch.category !== undefined && isPlacementExpectation(field)),
      ))
  );
}

export type SessionPatchRoute = (
  key: string,
  patch: SessionPatch,
  options?: SessionPatchOptions,
) => Promise<SessionPatchOutcome | null>;
