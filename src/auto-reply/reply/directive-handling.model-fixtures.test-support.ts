import path from "node:path";
import { afterEach } from "vitest";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
export function baseAliasIndex(): ModelAliasIndex {
  return { byAlias: new Map(), byKey: new Map() };
}

export function baseConfig(): OpenClawConfig {
  return {
    commands: { text: true },
    agents: { defaults: {} },
  } as unknown as OpenClawConfig;
}

export function createSessionEntry(
  overrides?: Partial<InternalSessionEntry>,
): InternalSessionEntry {
  return {
    sessionId: "s1",
    updatedAt: Date.now(),
    delivery: { kind: "none" },
    ...overrides,
  };
}

const sessionTempDirs = useSessionStoreTempDirs(afterEach, "openclaw-directive-");
export async function persistedSession(
  initial: Partial<InternalSessionEntry>,
  concurrent: Partial<SessionEntry>,
  sessionKey = "agent:main:dm:1",
) {
  const storePath = path.join(sessionTempDirs.make(), "sessions.json");
  const sessionEntry = createSessionEntry(initial);
  const persistedEntry = { ...sessionEntry, updatedAt: sessionEntry.updatedAt + 1, ...concurrent };
  await replaceSessionEntry({ sessionKey, storePath }, persistedEntry);
  return {
    sessionKey,
    storePath,
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
    persistedEntry,
  };
}

export function createGptAliasIndex(): ModelAliasIndex {
  return {
    byAlias: new Map([["gpt", { alias: "gpt", ref: { provider: "openai", model: "gpt-4o" } }]]),
    byKey: new Map([["openai/gpt-4o", ["gpt"]]]),
  };
}
