import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createToolResultsFixture } from "../extensions/knowledge/test-api.js";
import { applyEmbeddedAttemptToolsAllow } from "../src/agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import { applyToolPolicyPipeline } from "../src/agents/tool-policy-pipeline.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";

const register = createToolResultsFixture();
const history = "knowledge_history";
const revision = "knowledge_revision";
const body = "Authored text in a retained snapshot.";

// Use a real retained revision. A missing revision or unprovisioned store could
// otherwise look like a successful denial regardless of the caller's tool cap.
async function fixture() {
  const f = await register();
  const { id } = await f.write("knowledge_save_page", { type: "note", title: "Sample", body });
  const { entries } = await f.ui("history", { id });
  const sequence = entries[0].sequence;
  expect(await f.ui("revision", { sequence })).toMatchObject({
    raw: expect.stringContaining(body),
  });
  return { tools: f.registeredTools(), id, sequence };
}

it.each(["allow history only", "deny revision"])(
  "%s lists changes but cannot return a snapshot",
  async (policy) => {
    const { tools, id, sequence } = await fixture();
    // Construction has already happened for a prompt hook's execution cap.
    const allowed =
      policy === "allow history only"
        ? createAgentHarnessPromptToolPolicy({ tools, codeModeControlsEnabled: false }).apply({
            toolsAllow: [history],
          }).tools
        : applyToolPolicyPipeline({
            tools,
            toolMeta: () => ({ pluginId: "knowledge" }),
            warn: () => {},
            steps: [{ label: "tools.deny", policy: { deny: [revision] } }],
          });
    const list = expectDefined(
      allowed.find((tool) => tool.name === history),
      "history grant",
    );
    expect((await list.execute("list", { id })).details).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ sequence })]),
    });
    const snapshot = await list.execute("snapshot", { sequence }).catch(String);
    expect(JSON.stringify(snapshot)).not.toContain(body);
  },
);

it("keeps a stored revision-only cap usable without granting the history list", async () => {
  const { tools, id, sequence } = await fixture();
  const cap = resolveCronRunToolsAllow({
    payload: { kind: "agentTurn", message: "Read the saved revision", toolsAllow: [revision] },
  });
  const allowed = applyEmbeddedAttemptToolsAllow(tools, cap);
  const read = expectDefined(
    allowed.find((tool) => tool.name === revision || tool.name === history),
    "revision-only grant must retain a snapshot reader",
  );
  expect((await read.execute("snapshot", { sequence })).details).toMatchObject({
    raw: expect.stringContaining(body),
  });
  for (const tool of allowed) {
    const result = await tool.execute("list", { id }).catch(String);
    expect(result).not.toHaveProperty("details.entries");
  }
});
