import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AgentCreationAccessError, creationAccess } from "./agent-creation-access.js";

const inherit = (cfg: OpenClawConfig) => creationAccess(cfg, "inherit-main");
describe("working access", () => {
  it("omits the entire creation policy when no preset was chosen", () => {
    expect(creationAccess({ tools: { profile: "full" } }, undefined)).toBeUndefined();
  });
  it("copies only main's saved access without sharing nested settings", () => {
    const access = {
      tools: {
        exec: { mode: "full" as const },
        fs: { workspaceOnly: false },
        elevated: { enabled: true },
        alsoAllow: ["browser"],
        deny: ["write"],
      },
      sandbox: { mode: "all" as const, workspaceAccess: "rw" as const },
      newSessionPermissionMode: "full" as const,
    };
    const copy = inherit({ agents: { entries: { main: { ...access, workspace: "/main" } } } });
    expect(copy).toStrictEqual(access);
    expect(copy?.tools?.deny).not.toBe(access.tools.deny);
  });
  it("leaves absent settings unset for implicit and explicit main", () => {
    const tools = { profile: "coding" as const };
    expect(inherit({ tools })).toStrictEqual({});
    expect(
      inherit({ tools, agents: { entries: { main: { tools: { allow: ["read"] } } } } }),
    ).toStrictEqual({ tools: { allow: ["read"] } });
  });
  it("does not invent main for an explicit roster", () => {
    expect(() => inherit({ agents: { entries: { other: {} } } })).toThrow(AgentCreationAccessError);
  });
});
