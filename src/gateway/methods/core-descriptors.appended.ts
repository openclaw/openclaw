import {
  CONTROL_PLANE_WRITE,
  OBSERVATION,
  OWN_SESSION_WRITE,
  PROFILE_DEPENDENT,
} from "./core-descriptor-options.js";
import type { CoreGatewayMethodSpecRow } from "./core-descriptor-types.js";

// Append new rows here to preserve the order of existing core method descriptors.
export const CORE_GATEWAY_METHOD_SPECS_APPENDED = [
  ["openclawId.status", "openclaw-id", "operator.read", "2026.11"],
  ["openclawId.people", "openclaw-id", "operator.admin", "2026.11"],
  ["openclawId.authority", "openclaw-id", "operator.admin", "2026.11", CONTROL_PLANE_WRITE],
  ["openclawId.account", "openclaw-id", "operator.read", "2026.11"],
  ["chat.steerNow", "chat", "operator.write", "2026.11", OWN_SESSION_WRITE],
  ["toolUsage.status", "tool-usage", "operator.admin", "2026.11"],
  ["toolUsage.import", "tool-usage", "operator.admin", "2026.11", CONTROL_PLANE_WRITE],
  ["toolUsage.reset", "tool-usage", "operator.admin", "2026.11", CONTROL_PLANE_WRITE],
  ["sessions.steerTarget", "sessions-messaging", "operator.write", "2026.11", OWN_SESSION_WRITE],
  ["sessions.steerActive", "sessions-messaging", "operator.write", "2026.11", OWN_SESSION_WRITE],
  ["openclaw.setup.options", "system-agent", "operator.admin", "2026.11"],
  ["sessions.files.stat", "sessions-files", "operator.read", "2026.11"],
  ["skills.categories", "skills", "operator.read", "2026.11"],
  [
    "projects.moveSessionOptions",
    "projects-session-move",
    "operator.write",
    "2026.11",
    OWN_SESSION_WRITE,
  ],
  ["projects.moveSession", "projects-session-move", "operator.write", "2026.11", OWN_SESSION_WRITE],
  ["cron.acknowledgeFailure", "cron", "operator.read", "2026.11"],
  ["projects.rename", "projects", "operator.admin", "2026.11"],
  ["sessions.catalog.route", "session-catalog", "operator.sessions.read", "2026.11"],
  ["session.members.setAccess", "sessions-sharing", "operator.write", "2026.11"],
  ["chat.pendingInputs.own", "chat", "operator.sessions.read", "2026.11", PROFILE_DEPENDENT],
  [
    "models.authProfileRename",
    "models-auth-order",
    "operator.admin",
    "2026.11",
    CONTROL_PLANE_WRITE,
  ],
  ["templates.add.status", "templates-add", "operator.admin", "2026.11", OBSERVATION],
  ["mcp.authStatus", "mcp-auth-status", "operator.read", "2026.11"],
  ["worktrees.sessionOwners", "worktrees", "operator.write", "2026.12"],
  ["chat.videoUpload", "chat", "operator.write", "2026.12", OWN_SESSION_WRITE],
  ["sessions.newChat.shown", "sessions-subscriptions", "operator.read", "2026.12"],
] as const satisfies readonly CoreGatewayMethodSpecRow[];
