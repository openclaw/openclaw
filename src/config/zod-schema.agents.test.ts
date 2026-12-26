import { describe, expect, it } from "vitest";
import { AgentsSchema } from "./zod-schema.agents.js";
import { OpenClawSchema } from "./zod-schema.js";

describe("model profile selection", () => {
  it.each(["auto", "openclaw/base", "vendor.example/profile-2.0"])(
    "preserves %s at both config scopes",
    (modelProfile) => {
      const agents = { defaults: { modelProfile }, entries: { main: { modelProfile } } };
      expect(AgentsSchema.parse(agents)).toEqual(agents);
      expect(AgentsSchema.parse({ entries: { main: {} } })?.defaults).toBeUndefined();
    },
  );

  it.each(["", "Auto", " base ", "openclaw", "/base", "openclaw/base/extra", "../base", false])(
    "rejects noncanonical profile selection %j at either scope",
    (modelProfile) => {
      for (const agents of [
        { defaults: { modelProfile }, entries: { main: {} } },
        { entries: { main: { modelProfile } } },
      ]) {
        const result = AgentsSchema.safeParse(agents);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues.map(({ path }) => path.at(-1))).toContain("modelProfile");
        }
      }
    },
  );
});

describe("agent recommended prompts", () => {
  it("shares plugin whitespace and Unicode limits", () => {
    const recommendedPrompts = ["  Brief\n me  ", "🦞".repeat(128)];
    expect(AgentsSchema.parse({ entries: { briefing: { recommendedPrompts } } })).toMatchObject({
      entries: { briefing: { recommendedPrompts: ["Brief me", "🦞".repeat(128)] } },
    });
  });
  it.each([undefined, [], ["Brief me", "Set up a repository"]])(
    "accepts optional starters %j",
    (recommendedPrompts) => {
      const result = AgentsSchema.safeParse({
        entries: { briefing: { description: "Follows repositories.", recommendedPrompts } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toMatchObject({ entries: { briefing: { recommendedPrompts } } });
      }
    },
  );
  it.each(["Brief me", [""], ["   "], [12], ["a", "b", "c", "d"], ["x".repeat(129)]])(
    "rejects invalid starters %j",
    (recommendedPrompts) => {
      expect(
        AgentsSchema.safeParse({ entries: { briefing: { recommendedPrompts } } }).success,
      ).toBe(false);
    },
  );
});

describe("workspace file modes", () => {
  it.each(["0600", "0620", "0640", "0660"])("accepts %s at either scope", (mode) => {
    expect(
      AgentsSchema.safeParse({
        defaults: { workspaceFileMode: mode },
        entries: { main: { workspaceFileMode: mode } },
      }).success,
    ).toBe(true);
  });

  it.each(["600", "0400", "0644", "0700", "1660", "0666", 0o660])(
    "rejects unsafe or non-octal-string mode %j with a useful error",
    (mode) => {
      for (const config of [
        { defaults: { workspaceFileMode: mode }, entries: { main: {} } },
        { entries: { main: { workspaceFileMode: mode } } },
      ]) {
        const result = AgentsSchema.safeParse(config);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues[0]?.message).toContain("0600, 0620, 0640, or 0660");
        }
      }
    },
  );
});

describe("delegated persistent change approval", () => {
  it.each([true, false, undefined])(
    "preserves %s at global and agent scope",
    (autoApproveChanges) => {
      const openclaw = autoApproveChanges === undefined ? {} : { autoApproveChanges };
      const config = {
        tools: { openclaw },
        agents: { entries: { main: { tools: { openclaw } } } },
      };
      const result = OpenClawSchema.safeParse(config);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.tools?.openclaw).toEqual(openclaw);
        expect(result.data.agents?.entries?.main?.tools?.openclaw).toEqual(openclaw);
      }
    },
  );

  it.each(["true", 1, null])("rejects non-boolean authorization %j", (autoApproveChanges) => {
    const tools = { openclaw: { autoApproveChanges } };
    expect(OpenClawSchema.safeParse({ tools }).success).toBe(false);
    expect(AgentsSchema.safeParse({ entries: { main: { tools } } }).success).toBe(false);
  });
});

describe("agent roster ownership", () => {
  it("rejects an empty roster after load-time migration", () => {
    expect(AgentsSchema.safeParse({ entries: {} }).success).toBe(false);
  });

  it("rejects a markerless multi-agent roster without explicit ownership", () => {
    const result = AgentsSchema.safeParse({ entries: { alpha: {}, beta: {} } });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('agents.ownership="explicit"');
      expect(result.error.issues[0]?.message).toContain("run openclaw doctor");
    }
  });

  it("rejects multiple legacy default markers", () => {
    expect(
      AgentsSchema.safeParse({
        entries: { alpha: { default: true }, beta: { default: true } },
      }).success,
    ).toBe(false);
  });

  const spellings = ["o", "O"].flatMap((o) =>
    ["p", "P"].flatMap((p) => ["s", "S"].map((s) => o + p + s)),
  );
  it.each(spellings.flatMap((first) => spellings.map((second) => ({ first, second }))))(
    "requires one canonical agent identity for $first and $second",
    ({ first, second }) => {
      const entries =
        first === second ? { [first]: {} } : { [first]: {}, archive: {}, [second]: {} };
      const result = AgentsSchema.safeParse({ ownership: "explicit", entries });

      if (first === second) {
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data?.entries).toEqual(entries);
        }
      } else {
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toEqual([
            {
              code: "custom",
              path: ["entries", second],
              message: `agents.entries keys "${first}" and "${second}" resolve to the same agent id "ops"; rename one key so each agent has a unique id`,
            },
          ]);
        }
      }
    },
  );

  it("rejects a legacy marker with explicit ownership", () => {
    expect(
      AgentsSchema.safeParse({
        ownership: "explicit",
        entries: { alpha: { default: true }, beta: {} },
      }).success,
    ).toBe(false);
  });
});

describe("explicit ambient agent targets", () => {
  it("rejects an unknown explicit target", () => {
    const result = OpenClawSchema.safeParse({
      agents: { defaults: { systemAgent: { agentId: "missing" } }, entries: { main: {} } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("Unknown agent id");
    }
  });

  it.each([
    { name: "an unknown agent", sessionKey: "agent:missing:notifications" },
    {
      name: "an agent id that only normalizes to a known one",
      sessionKey: "agent:!:notifications",
    },
    { name: "a blank value", sessionKey: " " },
    { name: "a key that names no agent", sessionKey: "notifications" },
  ])("rejects a notification session key with $name", ({ sessionKey }) => {
    const result = OpenClawSchema.safeParse({
      agents: { entries: { main: {} } },
      gateway: { nodes: { notifications: { sessionKey } } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path.slice(0, 4)).toEqual([
        "gateway",
        "nodes",
        "notifications",
        "sessionKey",
      ]);
    }
  });

  it("accepts a notification session key of a configured agent", () => {
    expect(
      OpenClawSchema.safeParse({
        agents: { entries: { ops: {} } },
        gateway: { nodes: { notifications: { sessionKey: "agent:ops:notifications" } } },
      }).success,
    ).toBe(true);
  });

  it("lets only the owner name the main session as the notification target under the global scope", () => {
    const base = {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {}, ops: {} },
        defaults: { systemAgent: { agentId: "ops" } },
      },
      session: { scope: "global" as const, mainKey: "home" },
    };
    for (const sessionKey of ["agent:main:main", "agent:main:home"]) {
      const refused = OpenClawSchema.safeParse({
        ...base,
        gateway: { nodes: { notifications: { sessionKey } } },
      });
      expect(refused.success).toBe(false);
    }
    for (const sessionKey of ["agent:ops:main", "agent:ops:home", "agent:main:notifications"]) {
      expect(
        OpenClawSchema.safeParse({
          ...base,
          gateway: { nodes: { notifications: { sessionKey } } },
        }).success,
      ).toBe(true);
    }
  });

  it("accepts configured system-agent, compatibility, and Talk targets", () => {
    expect(
      OpenClawSchema.safeParse({
        agents: {
          defaults: {
            systemAgent: { agentId: "ops" },
            authInheritance: { agentId: "ops" },
            sessionStore: { agentId: "ops" },
          },
          entries: { ops: {} },
        },
        talk: { agentId: "ops" },
      }).success,
    ).toBe(true);
  });
});

describe("agent GitHub sandbox identity", () => {
  const profileId = "ghp_0123456789abcdef0123456789abcdef";

  it("accepts an explicit sandbox identity opt-in for one agent", () => {
    const github = { profileId, allowInSandbox: true };
    const result = AgentsSchema.safeParse({ entries: { release: { tools: { github } } } });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data?.entries?.release?.tools?.github).toEqual(github);
    }
  });

  it("rejects a non-boolean sandbox identity opt-in", () => {
    const result = AgentsSchema.safeParse({
      entries: { release: { tools: { github: { profileId, allowInSandbox: "true" } } } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({
          path: ["entries", "release", "tools", "github", "allowInSandbox"],
        }),
      ]);
    }
  });

  it("rejects a global sandbox identity opt-in", () => {
    const result = OpenClawSchema.safeParse({
      tools: { github: { profileId, allowInSandbox: true } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({ path: ["tools", "github"], code: "unrecognized_keys" }),
      ]);
    }
  });
});
