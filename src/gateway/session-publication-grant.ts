import { randomBytes } from "node:crypto";
import {
  resolveSessionPublicShare,
  type SessionPublicShareGrant,
} from "../config/sessions/session-public-share.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { withHookTimeout } from "../plugins/hook-timeout.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  publicSessionCardPublicationId,
  publicSessionEntryTitle,
} from "./control-ui-public-session-card-input.js";

export function prepareSessionPublicShareGrant(
  entry: SessionEntry,
  sessionKey: string,
): SessionPublicShareGrant {
  if (entry.incognito || isIncognitoSessionKey(sessionKey)) {
    throw new Error("Incognito sessions cannot be published.");
  }
  const grant = resolveSessionPublicShare(entry) ?? {
    id: randomBytes(24).toString("hex"),
    sessionId: entry.sessionId,
    createdAt: Date.now(),
  };
  registerSecretValueForRedaction(grant.id);
  return grant;
}

export async function notifyPublicSessionPublished(
  agentId: string,
  shareId: string,
  entry: SessionEntry,
) {
  const hooks = getGlobalHookRunner();
  if (hooks?.hasHooks("public_session_published")) {
    await withHookTimeout(
      hooks.runPublicSessionPublished(
        {
          publicationId: publicSessionCardPublicationId(agentId, shareId),
          title: publicSessionEntryTitle(entry),
        },
        { agentId },
      ),
      resolveTimeoutMs("hooks.public-session-published", 100),
    ).catch(() => {});
  }
}
