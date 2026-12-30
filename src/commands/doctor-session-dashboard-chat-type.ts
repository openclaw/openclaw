import { note } from "../../packages/terminal-core/src/note.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ExistingAgentDatabaseTarget } from "../infra/session-sqlite-migration-readers.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { repairCanonicalSessionEntries } from "./doctor-session-delivery-state.js";

function isUnstampedDashboardRoot(
  entry: SessionEntry,
  sessionKey: string,
  cfg: OpenClawConfig,
): boolean {
  if (entry.chatType !== undefined || entry.createdVia !== "operator") {
    return false;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.rest.startsWith("dashboard:") || isIncognitoSessionKey(sessionKey)) {
    return false;
  }
  if (entry.incognito || entry.spawnedBy || entry.forkSource || entry.pluginOwnerId) {
    return false;
  }
  if (entry.delivery?.kind === "external") {
    return false;
  }
  return entry.parentSessionKey === resolveAgentMainSessionKey({ cfg, agentId: parsed.agentId });
}

export async function repairLegacyDashboardChatTypes(params: {
  apply: boolean;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  targets?: readonly ExistingAgentDatabaseTarget[];
  integrityCheck?: "quick" | "full";
  assertCurrent?: () => void;
}) {
  const sessionKeys: string[] = [];
  const report = await repairCanonicalSessionEntries({
    ...params,
    updateDeliveryProjection: false,
    transform(entry, sessionKey, phase) {
      if (!isUnstampedDashboardRoot(entry, sessionKey, params.cfg)) {
        return entry;
      }
      if (phase === (params.apply ? "repair" : "scan")) {
        sessionKeys.push(sessionKey);
      }
      return { ...entry, chatType: "direct" };
    },
  });
  if (sessionKeys.length > 0) {
    const verb = params.apply ? "Recorded" : "Would record";
    note(
      [
        `- ${verb} ${sessionKeys.length} dashboard chat(s) as direct chats so their linked automations can use memory:`,
        ...sessionKeys.map((key) => `  - ${key}`),
        ...(params.apply ? [] : ['- Run "openclaw doctor --fix" to record them.']),
      ].join("\n"),
      "Session chat type",
    );
  }
  return report;
}
