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
  const explainToolAvailability = vi.fn(
    async ({ toolNames }: { toolNames: readonly string[] }) => ({
      tools: toolNames.map((name) => ({
        name,
        available: !["skills_read", "knowledge_scribe_checkpoint"].includes(name),
      })),
    }),
  );
  Object.assign(api.runtime.agent, { explainToolAvailability });
  const service = createKnowledgeService(api);
  const check = (readsSkills: boolean) =>
    service.scribe_preflight({ agent: "main", scribe: { readsSkills } }, operatorContext(api));
  await expect(check(true)).resolves.toEqual({
    missing: ["skills_read", "knowledge_scribe_checkpoint"],
  });
  await expect(check(false)).resolves.toEqual({ missing: ["knowledge_scribe_checkpoint"] });
});
