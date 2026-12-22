import type { LegacyStateMigrationStep } from "./state-migrations.types.js";

export const legacyStateMigrationPreludeLayout = [
  ["session-entry-state-preparation", "doctor"],
  ["media-persistence", "doctor"],
  ["session-entry-state", "doctor"],
  ["cold-navigation", "doctor"],
  ["transcript-directives", "doctor-run"],
  ["worker-placement-execution-mode", "doctor"],
  ["profile-workspace", "doctor-mode"],
  ["plugin-migration-preparation", "doctor-mode"],
  ["orphan-session-keys", "doctor-mode"],
] as const;

export const legacyStateMigrationStepLayout = [
  ["device-auth", "shared", "all"],
  ["device-identity", "shared", "all"],
  ["meeting-transcripts", "shared", "all"],
  ["managed-worktrees", "shared", "all"],
  ["shared-auth-store", "shared", "all"],
  ["debug-proxy-capture", "shared", "all"],
  ["config-health", "shared", "all"],
  ["delivery-queues", "shared", "doctor"],
  ["pairing-stores", "shared", "doctor"],
  ["tui-last-session", "final", "doctor"],
  ["commitments", "final", "doctor"],
  ["audit-logs", "final", "doctor"],
  ["managed-outgoing-images", "final", "doctor"],
  ["apns-registrations", "final", "doctor"],
  ["exec-approvals", "final", "doctor"],
  ["mcp-oauth", "final", "doctor"],
  ["workspace-state", "final", "all"],
  ["web-push", "final", "doctor"],
  ["node-host", "final", "doctor"],
  ["rescue-pending", "final", "doctor"],
  ["skill-workshop", "final", "doctor"],
  ["channel-pairing", "final", "doctor"],
  ["plugin-doctor-state", "final", "all"],
  ["sessions", "final", "doctor-agent"],
  ["legacy-main-session-keys", "final", "automatic"],
  ["acp-session-metadata", "final", "doctor-agent"],
  ["agent-dir", "final", "agent"],
  ["plugin-doctor-post-session-state", "final", "doctor"],
] as const satisfies ReadonlyArray<
  readonly [
    id: string,
    phase: LegacyStateMigrationStep["phase"],
    scope: "all" | "doctor" | "automatic" | "doctor-agent" | "agent",
  ]
>;
