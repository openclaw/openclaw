import path from "node:path";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";

export function seedCodexCommandSession(
  storePath: string,
  sessionKey: string,
  entry: Partial<Parameters<typeof upsertSessionEntry>[0]["entry"]> = {},
  agentId?: string,
) {
  return upsertSessionEntry({
    storePath,
    sessionKey,
    ...(agentId ? { agentId } : {}),
    entry: { sessionId: "session-1", updatedAt: Date.now(), ...entry },
  });
}

export function createExplicitCodexStoreContext(
  tempDir: string,
  sessionKey: string,
  sessionId = "session-1",
) {
  const storePath = path.join(tempDir, "explicit", "sessions.json");
  const configuredStorePath = path.join(tempDir, "configured", "sessions.json");
  return {
    storePath,
    configuredStorePath,
    context: {
      sessionKey,
      sessionId,
      config: { session: { store: configuredStorePath } },
      sessionTarget: { agentId: "main", sessionId, sessionKey, storePath },
    },
  };
}
