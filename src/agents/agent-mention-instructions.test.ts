import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildAgentMentionInstruction,
  isSessionsSendAvailableForRun,
  resolveAgentMentionTargets,
} from "./agent-mention-instructions.js";

const cfg = {
  agents: {
    ownership: "explicit",
    entries: {
      main: {},
      designer: { identity: { name: "De`sig\nner" } },
      scyphazoan: { name: "Scyphazoan" },
    },
  },
} as OpenClawConfig;

it("labels targets from config, deduplicated, without characters that break the instruction", () => {
  expect(
    resolveAgentMentionTargets(cfg, [
      { agentId: "designer" },
      { agentId: "scyphazoan" },
      { agentId: "designer" },
    ]),
  ).toEqual([
    { agentId: "designer", name: "De sig ner" },
    { agentId: "scyphazoan", name: "Scyphazoan" },
  ]);
  expect(resolveAgentMentionTargets(cfg, undefined)).toEqual([]);
});

it("emits a trusted delegation instruction when sessions_send and agent-to-agent allow it", () => {
  const fragment = buildAgentMentionInstruction({
    cfg,
    requesterAgentId: "main",
    targets: resolveAgentMentionTargets(cfg, [{ agentId: "designer" }, { agentId: "scyphazoan" }]),
    sessionsSendAvailable: true,
  });
  expect(fragment?.kind).toBe("runtime-instruction");
  expect(fragment?.text).toContain(
    "The user addressed agents `designer` (De sig ner), `scyphazoan` (Scyphazoan) in this message.",
  );
  expect(fragment?.text).toContain("`sessions_send`");
  expect(fragment?.text).not.toContain("not reachable");
});

it.each([
  ["agent-to-agent is disabled", { tools: { agentToAgent: { enabled: false } } }, true],
  ["the allowlist omits the target", { tools: { agentToAgent: { allow: ["main"] } } }, true],
  ["sessions_send is unavailable", {}, false],
])("reports the agent unreachable when %s", (_case, overrides, sessionsSendAvailable) => {
  const fragment = buildAgentMentionInstruction({
    cfg: { ...cfg, ...overrides } as OpenClawConfig,
    requesterAgentId: "main",
    targets: [{ agentId: "designer" }],
    sessionsSendAvailable,
  });
  expect(fragment).toMatchObject({ kind: "runtime-instruction" });
  expect(fragment?.text).toContain("`designer`, but that agent is not reachable from this session");
  expect(fragment?.text).not.toContain("Delegate the part");
});

it("emits nothing without mentions or for the requester itself", () => {
  const build = (targets: { agentId: string }[]) =>
    buildAgentMentionInstruction({
      cfg,
      requesterAgentId: "main",
      targets,
      sessionsSendAvailable: true,
    });
  expect(build([])).toBeUndefined();
  expect(build([{ agentId: "main" }])).toBeUndefined();
});

it("follows the run's explicit tool switches before configured policy", () => {
  expect(isSessionsSendAvailableForRun({ cfg, agentId: "main", disableTools: true })).toBe(false);
  expect(isSessionsSendAvailableForRun({ cfg, agentId: "main", toolsAllow: ["read"] })).toBe(false);
  const denied = { ...cfg, tools: { deny: ["sessions_send"] } } as OpenClawConfig;
  expect(isSessionsSendAvailableForRun({ cfg: denied, agentId: "main" })).toBe(false);
});
