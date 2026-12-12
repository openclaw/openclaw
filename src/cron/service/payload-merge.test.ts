import { expect, it } from "vitest";
import type { CronPayload, CronPayloadPatch } from "../types.js";
import { mergeCronPayload } from "./payload-merge.js";

type MergeCase = [string, CronPayload, CronPayloadPatch, CronPayload];
const event = { kind: "systemEvent", text: "before" } as const;
const agent = { kind: "agentTurn", message: "after" } as const;
const command = { kind: "command", argv: ["echo", "after"] } as const;
const tools = { toolsAllow: ["read", "cron"] };
const defaultTools = { ...tools, toolsAllowIsDefault: true };

const agentPayload = {
  kind: "agentTurn",
  message: "after",
  model: "provider/model",
  fallbacks: ["provider/fallback"],
  thinking: "high",
  timeoutSeconds: 30,
  lightContext: true,
  allowUnsafeExternalContent: false,
} satisfies CronPayload;
const commandPayload = {
  kind: "command",
  argv: ["echo", "after"],
  cwd: "/synthetic-workspace",
  env: { SYNTHETIC: "yes" },
  input: "stdin",
  timeoutSeconds: 30,
  noOutputTimeoutSeconds: 5,
  outputMaxBytes: 1024,
} satisfies CronPayload;

const mergeCases = [
  [
    "preserves systemEvent toolsAllow when omitted",
    { ...event, ...tools },
    { kind: "systemEvent", text: "after" },
    { ...event, text: "after", ...tools },
  ],
  [
    "updates systemEvent toolsAllow",
    { ...event, ...tools },
    { kind: "systemEvent", toolsAllow: ["cron"] },
    { ...event, toolsAllow: ["cron"] },
  ],
  [
    "preserves toolsAllow from agentTurn to command",
    { ...agent, message: "before", ...tools },
    { ...command, argv: [...command.argv] },
    { ...command, argv: [...command.argv], ...tools },
  ],
  ["systemEvent to agentTurn with overrides", event, structuredClone(agentPayload), agentPayload],
  [
    "systemEvent to command with execution settings",
    event,
    structuredClone(commandPayload),
    commandPayload,
  ],
  [
    "command to script with execution limits",
    { kind: "command", argv: ["echo", "before"] },
    { kind: "script", script: "return {};", timeoutSeconds: 30, toolBudget: 5 },
    { kind: "script", script: "return {};", timeoutSeconds: 30, toolBudget: 5 },
  ],
  [
    "installs a newly stamped default marker on command",
    { kind: "command", argv: ["echo", "before"] },
    { kind: "command", ...defaultTools },
    { kind: "command", argv: ["echo", "before"], ...defaultTools },
  ],
  [
    "clears toolsAllow explicitly across a kind change",
    { ...event, ...tools },
    { ...agent, toolsAllow: null },
    agent,
  ],
  [
    "preserves default-cap provenance across a kind change",
    { ...event, ...defaultTools },
    agent,
    { ...agent, ...defaultTools },
  ],
  [
    "keeps exact mode when the same tools are echoed without it",
    { ...agent, toolsAllow: ["exec", "skills_read"], toolsAllowExact: true },
    { kind: "agentTurn", toolsAllow: ["skills_read", "exec", "exec"] },
    { ...agent, toolsAllow: ["skills_read", "exec", "exec"], toolsAllowExact: true },
  ],
  [
    "keeps exact mode when an edit replaces the tool list",
    { ...agent, toolsAllow: ["exec"], toolsAllowExact: true },
    { kind: "agentTurn", toolsAllow: ["Exec", "web_fetch"] },
    { ...agent, toolsAllow: ["Exec", "web_fetch"], toolsAllowExact: true },
  ],
  [
    "clears creator-default provenance when changing the matching mode",
    { ...agent, ...defaultTools, toolsAllowExact: true },
    { kind: "agentTurn", ...tools, toolsAllowExact: false },
    { ...agent, ...tools },
  ],
] satisfies MergeCase[];

it.each(mergeCases)("%s", (_label, existing, patch, expected) => {
  expect(mergeCronPayload(structuredClone(existing), structuredClone(patch))).toEqual(expected);
});

it("requires explicit ordinary matching before moving an exact grant to another payload kind", () => {
  const exact = { ...agent, toolsAllow: ["write"], toolsAllowExact: true } satisfies CronPayload;
  const target = { kind: "systemEvent", text: "now", toolsAllow: ["write"] } as const;
  expect(() => mergeCronPayload(exact, { ...target, toolsAllow: ["write"] })).toThrow(
    /before changing its payload kind/,
  );
  const ordinary = mergeCronPayload(exact, {
    kind: "agentTurn",
    toolsAllow: ["write"],
    toolsAllowExact: false,
  });
  expect(mergeCronPayload(ordinary, { kind: "systemEvent", text: "now" })).toEqual(target);
});

it.each([true, false])("requires a tool list when switching exact mode to %s", (exact) => {
  const saved = { ...agent, toolsAllow: ["write"], toolsAllowExact: !exact };
  expect(() => mergeCronPayload(saved, { kind: "agentTurn", toolsAllowExact: exact })).toThrow(
    "requires toolsAllow",
  );
});
