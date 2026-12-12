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
  context.action.client.allowsAgent = (agent: string) => agent === "work";
  await service.scribe_assess(input, context);
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ agentId: "work" }));
  context.action.client.allowsAgent = () => false;
  await expect(service.scribe_assess(input, context)).rejects.toThrow();
  expect(complete).toHaveBeenCalledTimes(1);
});
