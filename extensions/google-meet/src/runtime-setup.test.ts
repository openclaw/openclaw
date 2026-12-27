import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { describe, expect, it, vi } from "vitest";
import { resolveGoogleMeetConfig } from "./config.js";
import { getGoogleMeetRuntimeSetupStatus } from "./runtime-setup.js";

describe("Google Meet runtime setup", () => {
  it.each([
    { budget: undefined, expected: 12_000 },
    { budget: 43, expected: 43 },
    { budget: 45_000, expected: 45_000 },
    { budget: 0, expected: 12_000 },
  ])(
    "checks remote audio on its own platform with setup budget $budget",
    async ({ budget, expected }) => {
      const invoke = vi.fn(async () => ({ ok: true }));
      const runtime = {
        nodes: {
          invoke,
          list: vi.fn(async () => ({
            nodes: [
              {
                caps: ["browser"],
                commands: ["browser.proxy", "googlemeet.chrome"],
                connected: true,
                displayName: "meet-node",
                nodeId: "node-1",
              },
            ],
          })),
        },
      } as unknown as PluginRuntime;

      const status = await getGoogleMeetRuntimeSetupStatus({
        config: resolveGoogleMeetConfig({ chromeNode: { node: "meet-node" } }),
        fullConfig:
          budget === undefined
            ? {}
            : { timeouts: { "plugin.google-meet.setup.node-audio": budget } },
        runtime,
        options: { mode: "agent", transport: "chrome-node" },
      });

      expect(invoke).toHaveBeenCalledWith({
        command: "googlemeet.chrome",
        nodeId: "node-1",
        params: {
          action: "setup",
          audioBackend: "auto",
          audioBufferBytes: 4_096,
          audioFormat: "pcm16-24khz",
        },
        timeoutMs: expected,
      });
      expect(status.ok).toBe(true);
    },
  );
});
