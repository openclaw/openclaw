import { expect, it, vi } from "vitest";
import { createKnowledgeService } from "./service.js";
import { hostApi, operatorContext, useTestTempDirs } from "./test-support.js";
const dirs = useTestTempDirs();
it("assesses through the selected authorized agent only", async () => {
  const { api } = hostApi(dirs.make("scribe-assess-"), { agents: ["main", "work"] });
  const complete = vi.fn(async () => ({
    text: JSON.stringify({ worth: false, reason: "No notes." }),
  }));
  Object.assign(api.runtime, { llm: { complete } });
  const service = createKnowledgeService(api);
  const input = { source: "Notes", skills: [], tools: [] };
  const context = operatorContext(api);
  context.action.agentId = "work";
  context.action.sessionKey = "agent:work:main";
  const allowsAgent = vi.fn(() => false);
  context.action.client.allowsAgent = allowsAgent;
  await service.scribe_assess(input, context);
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ agentId: "work" }));
  expect(allowsAgent).not.toHaveBeenCalled();
  context.action.agentId = "retired";
  await expect(service.scribe_assess(input, context)).rejects.toThrow();
  expect(complete).toHaveBeenCalledTimes(1);
});

it("preflights ingestion and limits the skill reader check to skill drafts", async () => {
  const { api } = hostApi(dirs.make("draft-preflight-"));
  const sandbox: { mode: string; sandboxed?: boolean } = { mode: "off" };
  const denied = new Set(["skills_read", "knowledge_scribe_checkpoint"]);
  const explainToolAvailability = vi.fn(
    async ({ toolNames, sessionKey }: { toolNames: readonly string[]; sessionKey?: string }) => ({
      sandbox,
      tools: toolNames.map((name) => ({
        name,
        available:
          !denied.has(name) && !(sessionKey && sandbox.sandboxed && name === "knowledge_grep"),
      })),
    }),
  );
  Object.assign(api.runtime.agent, { explainToolAvailability });
  const service = createKnowledgeService(api);
  const context = operatorContext(api);
  const check = (readsSkills: boolean) =>
    service.scribe_preflight(
      { agent: "main", scribe: { readsSkills, mcpTools: readsSkills ? [] : ["crm__search"] } },
      context,
    );
  await expect(check(true)).resolves.toEqual({
    missing: ["skills_read", "knowledge_scribe_checkpoint"],
  });
  await expect(check(false)).resolves.toEqual({ missing: ["knowledge_scribe_checkpoint"] });
  denied.clear();
  denied.add("knowledge_status");
  await expect(check(false)).resolves.toEqual({ missing: ["knowledge_status"] });
  denied.clear();
  await expect(check(true)).resolves.toEqual({ missing: [] });
  sandbox.mode = "non-main";
  await expect(check(true)).resolves.toEqual({ missing: ["skills_read"] });
  await expect(check(false)).resolves.toEqual({ missing: [] });
  sandbox.mode = "all";
  await expect(check(true)).resolves.toEqual({ missing: ["skills_read"] });
  context.action.agentId = "main";
  context.action.sessionKey = "agent:main:dock:notes";
  sandbox.sandboxed = false;
  await expect(check(true)).resolves.toEqual({ missing: [] });
  expect(explainToolAvailability).toHaveBeenCalledWith(
    expect.objectContaining({ sessionKey: context.action.sessionKey }),
  );
  sandbox.sandboxed = true;
  await expect(check(false)).resolves.toEqual({ missing: ["knowledge_grep"] });
  sandbox.sandboxed = false;
  denied.add("crm__search");
  await expect(check(false)).resolves.toEqual({ missing: ["crm__search"] });
  expect(explainToolAvailability).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionKey: context.action.sessionKey,
      pluginId: "bundle-mcp",
      toolNames: ["crm__search"],
    }),
  );
});
