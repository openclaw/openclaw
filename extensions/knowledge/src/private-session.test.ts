import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createKnowledgeService } from "./service.js";
import { storeFixture, toolContext, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

it("refuses Knowledge writes from a private session", async () => {
  const f = await storeFixture(tempDirs.make("knowledge-private-"), {
    policy: { writesEnabled: true, operatorRead: true },
  });
  const service = createKnowledgeService(f.api);
  const owner = toolContext(f.api);
  const privateOwner = { ...owner, tool: { ...owner.tool, privateSession: true } };
  const page = { title: "Private plan", type: "project", body: "Project page.\n" };

  await expect(
    service.save_page({ requestId: randomUUID(), ...page }, privateOwner),
  ).rejects.toThrow("Memory saving is off in this private session (/private off)");
  await expect(
    service.save_page({ requestId: randomUUID(), ...page }, owner),
  ).resolves.toBeDefined();
});
