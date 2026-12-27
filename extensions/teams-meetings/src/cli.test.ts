import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

const callGatewayFromCliMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/meeting-runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("openclaw/plugin-sdk/meeting-runtime")>();
  const adapter = original.MeetingPlatformAdapter;
  const defineBrowserMeetingPlugin: typeof adapter.defineBrowserMeetingPlugin = (spec) =>
    adapter.defineBrowserMeetingPlugin({
      ...spec,
      cli: { ...spec.cli, callGateway: callGatewayFromCliMock },
    });
  return {
    ...original,
    MeetingPlatformAdapter: { ...adapter, defineBrowserMeetingPlugin },
  };
});

import { teamsMeetingsPlugin } from "../index.js";

const resolveTeamsMeetingsConfig = teamsMeetingsPlugin.config.resolveConfig;

const MEETING_URL =
  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_cli_probe%40thread.v2/0";

afterEach(() => {
  callGatewayFromCliMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Microsoft Teams meetings CLI", () => {
  it.each([
    [undefined, "120000"],
    [2_000, "92000"],
    [75_000, "165000"],
  ] as const)(
    "forwards the requested probe deadline with gateway grace %s",
    async (grace, expected) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "plugin.teams-meetings.gateway.grace": grace }),
      );
      callGatewayFromCliMock.mockResolvedValue({ ok: true });
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);

      const program = new Command();
      (await teamsMeetingsPlugin.loadCli())({ program, config: resolveTeamsMeetingsConfig({}) });
      await program.parseAsync(
        ["teamsmeetings", "test-listen", MEETING_URL, "--timeout-ms", "90000"],
        { from: "user" },
      );

      expect(callGatewayFromCliMock).toHaveBeenCalledWith(
        "teamsmeetings.testListen",
        { json: true, timeout: expected },
        { url: MEETING_URL, timeoutMs: 90_000 },
        { progress: false, scopes: ["operator.admin"] },
      );
    },
  );
});
