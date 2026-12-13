import { describe, expect, it } from "vitest";
import { normalizeExecSafeBinProfilesInConfig } from "../config/normalize-exec-safe-bin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AgentCreationAccessError, creationAccess } from "./agent-creation-access.js";

const inherit = (cfg: OpenClawConfig) => creationAccess(cfg, "inherit-main");
const profile = "full";
const safe = { profile, fs: { workspaceOnly: true }, exec: { mode: "deny" } } as const;
function refuses(cfg: OpenClawConfig, path: string) {
  expect(() => inherit(cfg)).toThrow(
    new AgentCreationAccessError(
      `Cannot inherit ${path}; create restricted and configure explicitly.`,
    ),
  );
}
describe("strict working access", () => {
  it("omits the entire creation policy when no preset was chosen", () => {
    expect(
      creationAccess({ tools: { profile: "full", exec: { mode: "full" } } }, undefined),
    ).toBeUndefined();
  });
  for (const source of ["tools", "agents.entries.main.tools"] as const) {
    const config = (overrides: object): OpenClawConfig =>
      source === "tools"
        ? {
            tools: { profile, ...overrides },
            agents: { entries: { main: { tools: { profile: "coding" } } } },
          }
        : {
            tools: { profile: "coding" },
            agents: { entries: { main: { tools: { profile, ...overrides } } } },
          };
    it.each(
      Object.entries({
        allow: ["browser"],
        deny: ["browser"],
        alsoAllow: ["browser"],
        elevated: { enabled: true },
        subagents: { tools: { allow: ["browser"] } },
        byProvider: { provider: { profile: "full" } },
        toolsBySender: { owner: { allow: ["browser"] } },
        sessions: { visibility: "all" },
        agentToAgent: { enabled: true },
        sandbox: { tools: { allow: ["browser"] } },
      }),
    )("refuses %s at " + source, (key, value) => {
      refuses(config({ [key]: value }), source + "." + key);
    });
    it.each([
      ["profile", { profile: "custom" }],
      ["fs.workspaceOnly", { fs: { workspaceOnly: false } }],
      ["fs.workspaceOnly", { fs: {} }],
      ["fs.extra", { fs: { extra: true } }],
      ["exec.mode", { exec: { mode: "full" } }],
      ["exec.mode", { exec: { mode: "auto" } }],
      ["exec.mode", { exec: {} }],
      ...Object.entries({
        host: "gateway",
        env: { TEST: "1" },
        safeBins: ["echo"],
        safeBinProfiles: {},
        security: "allowlist",
        ask: "always",
      }).map(([key, value]) => ["exec." + key, { exec: { [key]: value } }] as const),
    ] as const)("refuses %s at " + source, (key, overrides) =>
      refuses(config(overrides), source + "." + key),
    );
  }
  it("materializes every field for profile-only implicit and explicit main", () => {
    const expected = { tools: safe, newSessionPermissionMode: "read-only" };
    expect(inherit({ tools: { profile } })).toEqual(expected);
    expect(inherit({ agents: { entries: { main: { tools: { profile } } } } })).toEqual(expected);
    expect(
      inherit({
        tools: { profile: "coding", exec: { mode: "ask" } },
        agents: {
          entries: {
            main: {
              tools: { profile, exec: { mode: "deny" } },
              newSessionPermissionMode: "guarded",
            },
          },
        },
      }),
    ).toEqual({ tools: safe, newSessionPermissionMode: "guarded" });
  });
  it("accepts explicit deny without ask, including runtime-normalized undefined keys", () => {
    const cfg: OpenClawConfig = { tools: structuredClone(safe) };
    normalizeExecSafeBinProfilesInConfig(cfg);
    expect(inherit(cfg)).toEqual({ tools: safe, newSessionPermissionMode: "read-only" });
  });
  it("refuses missing main, missing effective profile and legacy defaults", () => {
    refuses({ agents: { entries: { other: {} } } }, "agents.entries.main");
    refuses({ tools: { profile: undefined } }, "tools.profile");
    refuses(
      { agents: { defaults: { tools: { profile: "coding" } } } } as OpenClawConfig,
      "agents.defaults.tools",
    );
  });
  it.each(["full", "workspace"] as const)("refuses attended mode %s", (mode) =>
    refuses(
      { tools: { profile }, agents: { entries: { main: { newSessionPermissionMode: mode } } } },
      "agents.entries.main.newSessionPermissionMode",
    ),
  );
  it("does not discard sandbox restrictions", () => {
    refuses(
      { tools: { profile }, agents: { defaults: { sandbox: { mode: "all" } } } },
      "agents.defaults.sandbox.mode",
    );
    refuses(
      {
        tools: { profile },
        agents: { entries: { main: { sandbox: { mode: "off", scope: "agent" } } } },
      },
      "agents.entries.main.sandbox.scope",
    );
  });
});
