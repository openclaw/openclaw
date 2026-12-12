import { expect, it } from "vitest";
import { createPersonalInstructionsTool } from "./personal-instructions-tool.js";

it("refuses to save personal instructions in a private session", async () => {
  const tool = createPersonalInstructionsTool("main", true);
  const result = await tool.execute("private-call", {
    action: "set",
    content: "Remember that I like examples.",
    expectedHash: null,
  });
  expect(result.details).toEqual({
    status: "blocked",
    message: "Memory saving is off in this private session (/private off)",
  });
});
