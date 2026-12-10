import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it } from "vitest";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { captureSessionEventTargetForHost } from "./session-event-handoff.js";
import { configureEventState, runEventFixture } from "./session-event.test-support.js";

it.for([
  { shape: "host-prepared CLI pin", prepared: true, captures: true },
  { shape: "adapter-supplied surface", prepared: undefined, captures: false },
] as const)(
  "applies the producer bound only to unprepared surfaces: $shape",
  async ({ prepared, captures }, { signal: _signal, onTestFinished }) => {
    await runEventFixture("session-event-large-surface", onTestFinished, async (state) => {
      await configureEventState(state, {
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const scope = { agentId: "main", sessionKey: "agent:main:large-surface" };
      await replaceSessionEntry(scope, {
        sessionId: "large-surface",
        lifecycleRevision: "same-generation",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
      // A claude-cli run with many MCP connectors pins a surface beyond the 512-name bound.
      const surface = [
        "read",
        ...Array.from({ length: 512 }, (_, index) => `mcp_connector_${index}`),
      ];
      const capture = () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: scope.sessionKey,
            sessionEventToolsAllow: surface,
            ...(prepared ? { sessionEventToolsAllowHostPrepared: true as const } : {}),
            receiptAuthority: () => true,
          },
          () => captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
        );
      if (!captures) {
        await expect(capture()).rejects.toThrow(
          "Session event producer tool surface exceeds the supported bound",
        );
        return;
      }
      const target = await capture();
      // The completion keeps the full pinned ceiling, including names past the old bound.
      expect(target.toolsAllow).toEqual(expect.arrayContaining(surface));
      expect(target.toolsAllow).not.toContain("write");
    });
  },
);
