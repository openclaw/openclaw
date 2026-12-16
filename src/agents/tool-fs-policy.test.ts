import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import {
  resolveEffectiveToolFsRootExpansionAllowed,
  resolveEffectiveToolFsWorkspaceOnly,
  resolveOpenClawMediaToolsFsPolicy,
  resolveOpenClawToolsFsPolicy,
} from "./tool-fs-policy.js";

function policy(tools: OpenClawConfig["tools"], agentTools?: AgentToolsConfig) {
  const cfg: OpenClawConfig = { tools };
  if (agentTools) {
    cfg.agents = { entries: { main: { tools: agentTools } } };
  }
  return { cfg, agentId: "main" };
}

describe("resolveEffectiveToolFsWorkspaceOnly", () => {
  it("returns false by default when tools.fs.workspaceOnly is unset", () => {
    expect(resolveEffectiveToolFsWorkspaceOnly({ cfg: {}, agentId: "main" })).toBe(false);
  });

  it("uses global tools.fs.workspaceOnly when no agent override exists", () => {
    expect(resolveEffectiveToolFsWorkspaceOnly(policy({ fs: { workspaceOnly: true } }))).toBe(true);
  });

  it("prefers agent-specific tools.fs.workspaceOnly override over global setting", () => {
    expect(
      resolveEffectiveToolFsWorkspaceOnly(
        policy({ fs: { workspaceOnly: true } }, { fs: { workspaceOnly: false } }),
      ),
    ).toBe(false);
  });

  it("supports agent-specific enablement when global workspaceOnly is off", () => {
    expect(
      resolveEffectiveToolFsWorkspaceOnly(
        policy({ fs: { workspaceOnly: false } }, { fs: { workspaceOnly: true } }),
      ),
    ).toBe(true);
  });
});

describe("resolveEffectiveToolFsRootExpansionAllowed", () => {
  it("allows root expansion by default when no restrictive profile is configured", () => {
    expect(resolveEffectiveToolFsRootExpansionAllowed({ cfg: {}, agentId: "main" })).toBe(true);
  });

  it("does not re-enable root expansion from tools.fs alone under messaging profile (#47487)", () => {
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy({ profile: "messaging", fs: { workspaceOnly: false } }),
      ),
    ).toBe(false);
  });

  it("re-enables root expansion when alsoAllow explicitly includes read (#47487)", () => {
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy({ profile: "messaging", alsoAllow: ["read"], fs: { workspaceOnly: false } }),
      ),
    ).toBe(true);
  });

  it("prefers agent profile overrides over the global profile in both directions", () => {
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy({ profile: "messaging" }, { profile: "coding" }),
      ),
    ).toBe(true);
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy({ profile: "coding" }, { profile: "messaging" }),
      ),
    ).toBe(false);
  });

  it("uses agent alsoAllow in place of global alsoAllow when resolving expansion", () => {
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy({ profile: "messaging", alsoAllow: ["read"] }, { alsoAllow: ["message"] }),
      ),
    ).toBe(false);
  });

  it("honors agent workspaceOnly overrides over global fs opt-in", () => {
    expect(
      resolveEffectiveToolFsRootExpansionAllowed(
        policy(
          { profile: "messaging", fs: { workspaceOnly: false } },
          { fs: { workspaceOnly: true } },
        ),
      ),
    ).toBe(false);
  });
});

describe("resolveOpenClawToolsFsPolicy", () => {
  it("leaves unrestricted callers undefined for shared policy", () => {
    expect(resolveOpenClawToolsFsPolicy({ cfg: {}, agentId: "main" })).toBeUndefined();
    expect(resolveOpenClawToolsFsPolicy(policy({ fs: { workspaceOnly: false } }))).toBeUndefined();
  });

  it("lets an explicit session permission mode decide and pins its root", () => {
    expect(
      resolveOpenClawToolsFsPolicy({
        ...policy({ fs: { workspaceOnly: false } }),
        sessionPermissionPolicy: { mode: "workspace", root: "/work/root" },
      }),
    ).toEqual({ workspaceOnly: true, readOnly: false, root: "/work/root" });
    expect(
      resolveOpenClawToolsFsPolicy({
        ...policy({ fs: { workspaceOnly: true } }),
        sessionPermissionPolicy: { mode: "full", root: "/work/root" },
      }),
    ).toBeUndefined();
  });

  it("keeps the subagent attachment root readable without widening the workspace", () => {
    expect(
      resolveOpenClawToolsFsPolicy({
        ...policy({ fs: { workspaceOnly: true } }),
        attachmentReadRoot: "/state/attachments/child",
      }),
    ).toEqual({
      workspaceOnly: true,
      readOnly: false,
      readOnlyRoots: ["/state/attachments/child"],
    });
    expect(
      resolveOpenClawToolsFsPolicy({ cfg: {}, agentId: "main", attachmentReadRoot: "/x" }),
    ).toBeUndefined();
  });

  it("retains read-only session and participant restrictions", () => {
    expect(
      resolveOpenClawToolsFsPolicy({
        sessionPermissionPolicy: { mode: "read-only", root: "/workspace" },
      }),
    ).toMatchObject({ readOnly: true, workspaceOnly: true });
    expect(
      resolveOpenClawToolsFsPolicy({
        sessionPermissionPolicy: { mode: "full", sourceMode: "full", root: "/workspace" },
        participationCeiling: {
          kind: "send",
          profileId: "participant",
          sessionKey: "agent:main:shared",
          permission: "read-only",
        },
      }),
    ).toMatchObject({ readOnly: true, workspaceOnly: true });
  });
});

describe("resolveOpenClawMediaToolsFsPolicy", () => {
  it("keeps an explicit unrestricted policy for media tools", () => {
    expect(resolveOpenClawMediaToolsFsPolicy({ cfg: {}, agentId: "main" })).toEqual({
      workspaceOnly: false,
    });
    expect(resolveOpenClawMediaToolsFsPolicy(policy({ fs: { workspaceOnly: false } }))).toEqual({
      workspaceOnly: false,
    });
  });

  it("preserves session root and attachment roots for media tools", () => {
    expect(
      resolveOpenClawMediaToolsFsPolicy({
        ...policy({ fs: { workspaceOnly: true } }),
        sessionPermissionPolicy: { mode: "full", root: "/work/root" },
      }),
    ).toEqual({ workspaceOnly: false, root: "/work/root" });
    expect(
      resolveOpenClawMediaToolsFsPolicy({
        cfg: {},
        agentId: "main",
        attachmentReadRoot: "/x",
      }),
    ).toEqual({ workspaceOnly: false, readOnlyRoots: ["/x"] });
  });
});
