import { expect, it, vi } from "vitest";
import type { createOpenClawTools } from "../agents/openclaw-tools.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

const createTools = vi.hoisted(() =>
  vi.fn((_args: Parameters<typeof createOpenClawTools>[0]): unknown[] => []),
);

// mock-isolation: observes plugin tool options without constructing plugin or channel tools.
vi.mock("../agents/openclaw-tools.js", () => ({
  createOpenClawToolsAsync: async (...args: Parameters<typeof createTools>) => createTools(...args),
}));

import { resolveGatewayScopedTools } from "./tool-resolution.js";

it.each([true, false])(
  "tells loopback tools whether the session is private without a memory audience (%s)",
  async (privateSession) => {
    await withOpenClawTestState({ label: `gateway-tools-private-${privateSession}` }, async () => {
      createTools.mockClear();
      const sessionKey = "agent:main:private:gateway-tools";
      await upsertSessionEntryCore(
        {
          agentId: "main",
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          sessionKey,
        },
        { sessionId: "gateway-tools", updatedAt: 1, ...(privateSession ? { privateSession } : {}) },
      );
      await resolveGatewayScopedTools({
        cfg: {},
        sessionKey,
        senderIsOwner: true,
        surface: "loopback",
      });
      expect(createTools).toHaveBeenCalledOnce();
      expect(createTools.mock.calls[0]?.[0]?.privateSession).toBe(privateSession);
    });
  },
);
