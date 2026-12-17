import type { WorkboardAutomation, WorkboardWorkspaceAccess } from "@openclaw/workboard-contract";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
// Workboard automation helpers normalize trusted host-issued workspace provenance.
import type { WorkboardLinkedCreateInput } from "./store-inputs.js";
import { normalizeAutomation, normalizeBoundedString } from "./store-normalizers.js";
import { isAbsoluteWorkspacePath } from "./workspace-path.js";

function normalizeTrustedWorkspaceAccess(
  value: unknown,
  fallback?: WorkboardWorkspaceAccess,
): WorkboardWorkspaceAccess | undefined {
  if (value === undefined) {
    return fallback;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("workspace access must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (record.unrestricted === true) {
    return { unrestricted: true };
  }
  if (record.unrestricted !== false || !Array.isArray(record.roots)) {
    throw new Error("restricted workspace access requires roots.");
  }
  if (typeof record.writable !== "boolean") {
    throw new Error("restricted workspace access requires a writable flag.");
  }
  const roots = Array.from(
    new Set(
      record.roots.map((entry) => {
        const root = normalizeBoundedString(entry, undefined, 2000, "workspace access root");
        if (!root || !isAbsoluteWorkspacePath(root)) {
          throw new Error("workspace access roots must be absolute.");
        }
        return root;
      }),
    ),
  );
  if (roots.length === 0) {
    throw new Error("restricted workspace access requires at least one root.");
  }
  return { unrestricted: false, roots, writable: record.writable };
}

const WAKE_SESSION_KEY_MAX_LENGTH = 512;

export function normalizeWakeSessionKey(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const sessionKey = normalizeBoundedString(
    value,
    undefined,
    WAKE_SESSION_KEY_MAX_LENGTH,
    "wakeSessionKey",
  );
  if (!sessionKey || !parseAgentSessionKey(sessionKey)) {
    throw new Error("wakeSessionKey must be an agent session key, such as agent:main:main.");
  }
  return sessionKey;
}

export function addressableWakeSessionKey(sessionKey: string | undefined): string | undefined {
  return sessionKey &&
    sessionKey.length <= WAKE_SESSION_KEY_MAX_LENGTH &&
    parseAgentSessionKey(sessionKey)
    ? sessionKey
    : undefined;
}

export function normalizeCardAutomation(input: WorkboardLinkedCreateInput) {
  const workspaceAccess = normalizeTrustedWorkspaceAccess(input.workspaceAccess);
  const wakeSessionKey = normalizeWakeSessionKey(input.wakeSessionKey);
  return normalizeAutomation(
    {
      tenant: input.tenant,
      boardId: input.boardId,
      createdByCardId: input.createdByCardId,
      idempotencyKey: input.idempotencyKey,
      skills: input.skills,
      workspace: input.workspace,
      maxRuntimeSeconds: input.maxRuntimeSeconds,
      maxRetries: input.maxRetries,
      parallelizable: input.parallelizable,
      maxConcurrentPerOwner: input.maxConcurrentPerOwner,
      dispatchMode: input.dispatchMode,
      scheduledAt: input.scheduledAt,
      decisionOptions: input.decisionOptions,
      ask: input.ask,
      askKind: input.askKind,
    },
    {
      ...(workspaceAccess ? { workspaceAccess } : {}),
      ...(wakeSessionKey ? { wakeSessionKey } : {}),
    },
  );
}

export function normalizeAutomationPatch(
  patch: Record<string, unknown>,
  current?: WorkboardAutomation,
) {
  const workspaceAccess = Object.hasOwn(patch, "workspaceAccess")
    ? normalizeTrustedWorkspaceAccess(patch.workspaceAccess, current?.workspaceAccess)
    : current?.workspaceAccess;
  const wakeSessionKey = Object.hasOwn(patch, "wakeSessionKey")
    ? normalizeWakeSessionKey(patch.wakeSessionKey)
    : current?.wakeSessionKey;
  return normalizeAutomation(patch, { ...current, workspaceAccess, wakeSessionKey });
}
