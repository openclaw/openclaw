import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore as upsertAccessorSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createOpenClawTools } from "../openclaw-tools.js";

describe("goal tool assembly admits the runtime capability", () => {
  const tempDirs = useSessionStoreTempDirs(
    (cleanup) => afterEach(() => cleanup()),
    "goal-assembly-",
  );

  it("threads goalContinuationUnavailable from the assembled tool options into create_goal", async () => {
    const dir = tempDirs.make();
    const template = path.join(dir, "{agentId}", "sessions.json");
    const config: OpenClawConfig = { session: { store: template } };
    const sessionKey = "agent:ops:harness:acp-opencode:sess-1";
    const storePath = resolveSessionStorePathCore(template, { agentId: "ops" });
    await upsertAccessorSessionEntry(
      { storePath, sessionKey },
      { sessionId: "sess-1", updatedAt: 1 },
    );

    // Assemble the full OpenClaw tool set the way the gateway does, carrying the
    // same flag the host tool loopback sets on the grant. This exercises the
    // openclaw-tools.ts `createTool({ ...options })` plumbing, not just the
    // goal tool factory in isolation.
    const tools = createOpenClawTools({
      config,
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      disablePluginTools: true,
      disableMessageTool: true,
      goalContinuationUnavailable: true,
    });
    const createGoal = tools.find((tool) => tool.name === "create_goal");
    expect(createGoal).toBeDefined();

    const result = await createGoal!.execute("assembly-first-turn", {
      objective: "Ship the release checklist",
    });
    expect(result.details).toMatchObject({
      status: "refused",
      reason: "runtime_cannot_pursue_goals",
    });
  });

  it("leaves create_goal admitted when the assembled options omit the flag", async () => {
    const dir = tempDirs.make();
    const template = path.join(dir, "{agentId}", "sessions.json");
    const config: OpenClawConfig = { session: { store: template } };
    const sessionKey = "agent:ops:main";
    const storePath = resolveSessionStorePathCore(template, { agentId: "ops" });
    await upsertAccessorSessionEntry(
      { storePath, sessionKey },
      { sessionId: "sess-main", updatedAt: 1 },
    );

    const tools = createOpenClawTools({
      config,
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      disablePluginTools: true,
      disableMessageTool: true,
    });
    const createGoal = tools.find((tool) => tool.name === "create_goal");
    expect(createGoal).toBeDefined();

    const result = await createGoal!.execute("assembly-supported", {
      objective: "Ship the release checklist",
    });
    expect(result.details).toMatchObject({ status: "created" });
  });
});
