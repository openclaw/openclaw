import { describe, expect, it } from "vitest";
import {
  applyPublicAttemptToolsAllow,
  applyEmbeddedAttemptToolsAllow,
  mergeForcedEmbeddedAttemptToolsAllow,
} from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { exactToolAllowlist } from "../agents/tool-policy-shared.js";
import { createAccountCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { assertCronScriptToolScopes } from "./script-activation.js";
import { cronJobNeedsCreatorReauthorization, resolveCronRunToolsAllow } from "./tools-allow.js";

describe("cron job creator reauthorization detection", () => {
  const accountPolicy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: "agent:ailybot:telegram:direct:alex",
    ownerAccountId: "ailybot",
  });
  const base = {
    payload: { kind: "agentTurn" as const, toolsAllow: ["exec"] as string[] },
    scheduledToolPolicy: accountPolicy,
    owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
  };

  it("flags a DM-key account job with no recorded origin", () => {
    expect(cronJobNeedsCreatorReauthorization({ job: base })).toBe(true);
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, toolsAllowProvenance: undefined } }),
    ).toBe(true);
  });

  it("does not flag a job with a recorded external creator origin", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          toolsAllowProvenance: { callerOrigin: { kind: "external", channel: "telegram" } },
        },
      }),
    ).toBe(false);
  });

  it("does not flag a job with a recorded local creator origin", () => {
    const localOriginJob = {
      ...base,
      toolsAllowProvenance: { callerOrigin: { kind: "local" as const } },
    };
    expect(cronJobNeedsCreatorReauthorization({ job: localOriginJob })).toBe(false);
  });

  it("does not flag a group-key owner (the key resolves a channel)", () => {
    const groupPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:ailybot:telegram:group:-1004461251264",
      ownerAccountId: "ailybot",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: groupPolicy,
          owner: {
            sessionKey: "agent:ailybot:telegram:group:-1004461251264",
            accountId: "ailybot",
          },
        },
      }),
    ).toBe(false);
  });

  it("does not flag trusted-mode jobs or the default account", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: { version: 1, mode: "trusted" },
          owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
        },
      }),
    ).toBe(false);
    const defaultPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:main:telegram:direct:alex",
      ownerAccountId: "default",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: defaultPolicy,
          owner: { sessionKey: "agent:main:telegram:direct:alex", accountId: "default" },
        },
      }),
    ).toBe(false);
  });

  it("does not flag jobs without a tool cap", () => {
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, payload: { kind: "agentTurn" } } }),
    ).toBe(false);
  });

  it("flags a retained cap only when the job still constructs agent tools", () => {
    const command = { ...base, payload: { kind: "command", argv: ["true"], toolsAllow: ["exec"] } };
    expect(cronJobNeedsCreatorReauthorization({ job: command })).toBe(false);
    expect(
      cronJobNeedsCreatorReauthorization({
        job: { ...command, trigger: { script: "return { fire: false };" } },
      }),
    ).toBe(true);
  });
});

it("admits only the exact tool names of an exact cap at runtime", () => {
  const tools = ["skills_read", "notes", "notes_delete", "write", "apply_patch", "exec"].map(
    (name) => ({ name }),
  );
  const surface = (toolsAllowExact?: true) => {
    const toolsAllow = mergeForcedEmbeddedAttemptToolsAllow(
      resolveCronRunToolsAllow({
        payload: {
          kind: "agentTurn",
          message: "Run.",
          toolsAllow: ["skills_read", "notes", "write", "bash"],
          ...(toolsAllowExact && { toolsAllowExact }),
        },
      }),
      {},
    );
    return {
      listed: applyEmbeddedAttemptToolsAllow(tools, toolsAllow, {
        toolMeta: (tool) => (tool.name === "notes_delete" ? { pluginId: "notes" } : undefined),
      }).map((tool) => tool.name),
      callable: tools
        .map((tool) => tool.name)
        .filter((name) => isRuntimeToolAllowed(name, toolsAllow)),
    };
  };
  expect(surface(true)).toEqual({
    listed: ["skills_read", "notes", "write"],
    callable: ["skills_read", "notes", "write"],
  });
  expect(surface().listed).toEqual(expect.arrayContaining(["notes_delete", "apply_patch", "exec"]));
});

it("resolves an exact cap to its concrete names before the default shortcut", () => {
  const toolsAllow = resolveCronRunToolsAllow({
    payload: {
      kind: "agentTurn",
      message: "Run.",
      toolsAllow: ["Write", "*", "GrOuP:fs"],
      toolsAllowExact: true,
      toolsAllowIsDefault: true,
    },
    scheduledToolPolicy: { version: 1, mode: "trusted" },
  });
  expect(toolsAllow).toEqual(exactToolAllowlist(["write"]));
});

it("checks the actual tool names in an exact condition grant", () => {
  const cap = resolveCronRunToolsAllow({
    payload: {
      kind: "agentTurn",
      message: "Check",
      toolsAllow: ["sessions_list"],
      toolsAllowExact: true,
    },
  });
  expect(() =>
    assertCronScriptToolScopes({ scopes: ["operator.sessions.read"] }, cap),
  ).not.toThrow();
});

it("keeps literal selectors private across a copied cap and a public SDK call", () => {
  const tools = ["read", "skills_read", "=read"].map((name) => ({ name }));
  const grant = exactToolAllowlist(["read"]);
  expect(applyEmbeddedAttemptToolsAllow(tools, [...grant])).toEqual([tools[0]]);
  expect(applyEmbeddedAttemptToolsAllow(tools, [...grant, "skills_read"])).toEqual([tools[0]]);
  expect(applyPublicAttemptToolsAllow(tools, ["=read"])).toEqual([tools[2]]);
});
