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

export const expectedPlacement = (
  row: Pick<
    GatewaySessionRow,
    "sidebarRoot" | "sidebarParentHidden" | "sidebarParentKey" | "updatedAt" | "category"
  >,
) => ({
  expectedSidebarRoot: row.sidebarRoot === true,
  expectedSidebarParentKey:
    row.sidebarParentHidden && row.updatedAt != null
      ? { hiddenAt: row.updatedAt }
      : (row.sidebarParentKey ?? null),
  expectedCategory: row.category ?? null,
});

export const expectedSessionPlacement = (
  row: Parameters<typeof expectedPlacement>[0] & Pick<GatewaySessionRow, "archived">,
) => ({ ...expectedPlacement(row), expectedArchived: row.archived === true });

export const changesSessionPlacement = (patch: SessionPatch) =>
  patch.category !== undefined ||
  patch.sidebarParentKey !== undefined ||
  patch.sidebarRoot !== undefined;

export const isPlacementExpectation = (field: string) =>
  field === "expectedSidebarRoot" ||
  field === "expectedSidebarParentKey" ||
  field === "expectedArchived" ||
  field === "expectedCategory";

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

export function isSessionDeferredPatch(patch: Record<string, unknown>): boolean {
  const fields = Object.keys(patch);
  return (
    (fields.length === 1 && typeof patch.archived === "boolean") ||
    (fields.length > 0 &&
      fields.every(
        (field) =>
          field === "label" || field === "icon" || field === "color" || field === "category",
      ))
  );
}

export type SessionPatchRoute = (
  key: string,
  patch: SessionPatch,
  options?: SessionPatchOptions,
) => Promise<SessionPatchOutcome | null>;
