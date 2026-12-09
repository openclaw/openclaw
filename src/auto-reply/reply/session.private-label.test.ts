import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  initSessionState,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";

vi.mock("../../plugin-sdk/browser-maintenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/browser-maintenance.js")>()),
  closeTrackedBrowserTabsForSessions: vi.fn(async () => 0),
}));
vi.mock("../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: () => null,
}));
vi.mock("../../infra/channel-summary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/channel-summary.js")>()),
  buildChannelSummary: vi.fn(async () => []),
}));
vi.mock("../../agents/prepared-model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/prepared-model-catalog.js")>()),
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  readPreparedModelCatalog: vi.fn(async () => []),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

it.each([
  [true, "Private session"],
  [false, "Slack thread #dm: launch plans for the acquisition"],
])(
  "labels a Slack thread from its message text only outside a private session (private: %s)",
  async (privateSession, expected) => {
    const stateDir = tempDirs.make("openclaw-private-thread-label-");
    const storePath = path.join(stateDir, "sessions.json");
    const sessionKey = "agent:main:slack:direct:u1:thread:1700000000.000100";
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await writeSessionStoreFast(storePath, {
        [sessionKey]: {
          sessionId: "private-thread-label",
          updatedAt: Date.now(),
          ...(privateSession ? { privateSession: true as const } : {}),
        },
      });
      const initialized = await initSessionState({
        ctx: {
          Provider: "slack",
          Surface: "slack",
          ChatType: "direct",
          From: "slack:u1",
          To: "slack:u1",
          AccountId: "default",
          MessageThreadId: "1700000000.000100",
          SessionKey: sessionKey,
          ThreadLabel: "Slack thread #dm: launch plans for the acquisition",
          Body: "Hello",
          RawBody: "Hello",
        },
        cfg: { session: { store: storePath } },
      });
      expect(initialized.sessionEntry.displayName).toBe(expected);
      expect(resolveGatewaySessionDisplayName(sessionKey, initialized.sessionEntry)).toBe(expected);
    });
  },
);
