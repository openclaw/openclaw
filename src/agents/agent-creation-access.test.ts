import { describe, expect, it } from "vitest";
import { normalizeExecSafeBinProfilesInConfig } from "../config/normalize-exec-safe-bin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { creationAccess } from "./agent-creation-access.js";

const safe = { profile: "full", exec: { mode: "ask" }, fs: { workspaceOnly: true } } as const;
const inherit = (cfg: OpenClawConfig) => creationAccess(cfg, "inherit-main");
describe("creation-time working access", () => {
  it.each([
    ["sandbox.mode", { sandbox: { mode: "all" } }],
    ["sandbox.scope", { sandbox: { mode: "off", scope: "agent" } }],
    ["tools.elevated", { tools: { elevated: { enabled: true } } }],
    ["tools.subagents", { tools: { subagents: { tools: { allow: ["*"] } } } }],
    ["tools.fs.workspaceOnly", { tools: { fs: { workspaceOnly: false } } }],
    ["tools.fs.extra", { tools: { fs: { extra: true } } }],
    ["tools.exec.host", { tools: { exec: { host: "gateway" } } }],
    ["tools.exec.env", { tools: { exec: { env: {} } } }],
    ["tools.exec.safeBins", { tools: { exec: { safeBins: ["echo"] } } }],
    ["tools.exec.safeBinProfiles", { tools: { exec: { safeBinProfiles: { echo: {} } } } }],
    ["tools.exec.security", { tools: { exec: { security: "full" } } }],
    ["tools.exec.ask", { tools: { exec: { ask: "off" } } }],
    ["tools.exec.mode", { tools: { exec: { mode: "full" } } }],
    ["tools.exec.mode", { tools: { exec: { mode: "auto" } } }],
    ["tools.exec.mode", { tools: { exec: { mode: "allowlist" } } }],
    ["tools.toolsBySender", { tools: { toolsBySender: { owner: { allow: ["*"] } } } }],
    ["tools.byProvider", { tools: { byProvider: { provider: { profile: "full" } } } }],
    ["newSessionPermissionMode", { newSessionPermissionMode: "full" }],
    ["newSessionPermissionMode", { newSessionPermissionMode: "workspace" }],
  ] as const)("refuses nonportable %s by name", (key, main) => {
    expect(() => inherit({ tools: safe, agents: { entries: { main } } } as OpenClawConfig)).toThrow(
      key,
    );
  });

  it("distinguishes an absent main from the runtime's implicit main", () => {
    expect(() => inherit({ tools: safe, agents: { entries: { other: {} } } })).toThrow("main");
    expect(inherit({ tools: safe })).toEqual({ tools: safe });
    expect(inherit({ tools: safe, agents: { entries: { main: {} } } })).toEqual({ tools: safe });
  });
  it("refuses an unresolved profile or implicit unsafe host exec instead of copying an empty policy", () => {
    expect(() => inherit({})).toThrow("tools.profile");
    expect(() => inherit({ tools: { ...safe, profile: undefined } })).toThrow("tools.profile");
    expect(() => inherit({ tools: { profile: "full" } })).toThrow("tools.exec");
  });
  it("checks inherited sandbox and tool policy, not just the main entry", () => {
    expect(() =>
      inherit({ tools: safe, agents: { defaults: { sandbox: { mode: "all" } } } }),
    ).toThrow("sandbox.mode");
    expect(() => inherit({ tools: { ...safe, fs: { workspaceOnly: false } } })).toThrow(
      "tools.fs.workspaceOnly",
    );
  });
  it("uses pre-roster tool defaults only where the tool runtime uses them", () => {
    const legacy = { profile: "messaging", deny: ["browser"] };
    const cfg = { tools: safe, agents: { defaults: { tools: legacy } } } as OpenClawConfig;
    expect(inherit(cfg)).toMatchObject({ tools: { ...safe, ...legacy } });
    expect(() =>
      inherit({
        tools: safe,
        agents: { defaults: { tools: { exec: { mode: "ask" } } } },
      } as OpenClawConfig),
    ).toThrow("agents.defaults.tools.exec");
  });
  it("accepts the normalized absence of safe bins without transferring any safe-bin settings", () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: { tools: structuredClone(safe) } } } };
    normalizeExecSafeBinProfilesInConfig(cfg);
    expect(cfg.agents!.entries!.main!.tools!.exec).toHaveProperty("safeBinProfiles", undefined);
    expect(inherit(cfg)).toEqual({ tools: safe });
  });
  it("layers safe explicit exec fields without dropping a stricter global value", () => {
    expect(
      inherit({
        tools: { ...safe, exec: { security: "allowlist", ask: "always" } },
        agents: {
          entries: {
            main: { tools: { exec: { security: "deny" } }, newSessionPermissionMode: "read-only" },
          },
        },
      }),
    ).toMatchObject({
      tools: { exec: { security: "deny", ask: "always" } },
      newSessionPermissionMode: "read-only",
    });
  });
  it("preserves the effective profile, restrictions, and attended mode without sharing objects", () => {
    const deny = ["browser"];
    const source = {
      tools: { profile: "coding" as const, deny },
      newSessionPermissionMode: "guarded" as const,
    };
    const result = inherit({ tools: safe, agents: { entries: { main: source } } });
    expect(result).toEqual({
      tools: { ...safe, ...source.tools },
      newSessionPermissionMode: "guarded",
    });
    expect(result?.tools?.deny).not.toBe(deny);
  });
});
