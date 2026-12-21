import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import {
  createConfig,
  createRuntime,
  updateMSTeamsConfig,
} from "./monitor-lifecycle.test-helpers.js";
import { resetMSTeamsMonitorMocks, routeState } from "./monitor-lifecycle.test-support.js";
import { monitorMSTeamsProvider } from "./monitor.js";
import { resolveMSTeamsGroupToolPolicy } from "./policy.js";
import { resolveMSTeamsTeamsConfig } from "./resolve-allowlist.js";

const teamId = "19:team@thread.tacv2";
const channelId = "19:channel@thread.tacv2";
const lookup = vi.mocked(resolveMSTeamsTeamsConfig);
const readPolicy = (cfg: OpenClawConfig, accountId = "default") =>
  resolveMSTeamsGroupToolPolicy({ cfg, accountId, groupSpace: teamId, groupId: channelId });

afterEach(resetMSTeamsMonitorMocks);

describe("Microsoft Teams monitor group tool policy", () => {
  it("shares completed configured-name bindings with current tool-policy readers", async () => {
    const cfg = createConfig();
    updateMSTeamsConfig(cfg, {
      teams: {
        Engineering: { channels: { General: { tools: { deny: ["exec"] } } } },
      },
    });
    lookup.mockResolvedValueOnce({
      teams: { [teamId]: { channels: { [channelId]: { tools: { deny: ["exec"] } } } } },
      mapping: ["Engineering/General→configured IDs"],
      unresolved: [],
    });
    expect(readPolicy(cfg)).toBeUndefined();
    const abort = new AbortController();
    const task = monitorMSTeamsProvider({
      cfg,
      runtime: createRuntime(),
      abortSignal: abort.signal,
    });
    try {
      await routeState.ready.promise;
      expect(readPolicy(cfg)).toEqual({ deny: ["exec"] });
      expect(readPolicy({ ...cfg, session: { reset: { mode: "daily" } } })).toEqual({
        deny: ["exec"],
      });
      const edited = structuredClone(cfg);
      updateMSTeamsConfig(edited, {
        teams: { [teamId]: { channels: { [channelId]: { tools: { deny: ["read"] } } } } },
      });
      expect(readPolicy(edited)).toEqual({ deny: ["read"] });
      expect(
        readPolicy({ channels: { msteams: { accounts: { other: { teams: {} } } } } }, "other"),
      ).toBeUndefined();
    } finally {
      abort.abort();
      await task;
    }
    expect(readPolicy(cfg)).toBeUndefined();
  });
});
