import {
  normalizeSessionToolOverrides,
  sessionToolOverridesEqual,
} from "../../config/sessions/session-tool-overrides.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";

export const SESSION_SETTINGS_CHANGED_ERROR_REASON = "session-settings-changed";
export const ADOPTED_SESSION_SETTINGS_MESSAGE =
  "This chat already has its own permission settings. Send the message again.";
export type AdmittedChatSendSessionSettings =
  | Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">>
  | undefined;

export function captureAdmittedChatSendSessionSettings(params: {
  commit: boolean;
  entry: Pick<SessionEntry, "permissionMode" | "toolOverrides"> | undefined;
  expectedPermissionMode: NormalizedChatSendRequest["p"]["expectedPermissionMode"];
  expectedToolOverrides: NormalizedChatSendRequest["p"]["expectedToolOverrides"];
}): AdmittedChatSendSessionSettings {
  const { entry, expectedPermissionMode, expectedToolOverrides } = params;
  if (
    (expectedPermissionMode !== undefined &&
      (entry?.permissionMode ?? null) !== expectedPermissionMode) ||
    (expectedToolOverrides !== undefined &&
      !sessionToolOverridesEqual(entry?.toolOverrides, expectedToolOverrides))
  ) {
    throw new Error(SESSION_SETTINGS_CHANGED_ERROR_REASON);
  }
  if (!params.commit) {
    return undefined;
  }
  return Object.freeze({
    permissionMode: entry?.permissionMode,
    toolOverrides: normalizeSessionToolOverrides(entry?.toolOverrides),
  });
}

export function assertAdoptedChatSendSessionSettings(params: {
  admitted: AdmittedChatSendSessionSettings;
  entry: Pick<SessionEntry, "permissionMode" | "toolOverrides">;
  expectedPermissionMode: NormalizedChatSendRequest["p"]["expectedPermissionMode"];
  expectedToolOverrides: NormalizedChatSendRequest["p"]["expectedToolOverrides"];
}): void {
  let adopted: AdmittedChatSendSessionSettings;
  try {
    adopted = captureAdmittedChatSendSessionSettings({ ...params, commit: true });
  } catch {
    throw new Error(ADOPTED_SESSION_SETTINGS_MESSAGE);
  }
  if (
    (params.admitted?.permissionMode ?? null) !== (adopted?.permissionMode ?? null) ||
    !sessionToolOverridesEqual(params.admitted?.toolOverrides, adopted?.toolOverrides)
  ) {
    throw new Error(ADOPTED_SESSION_SETTINGS_MESSAGE);
  }
}
