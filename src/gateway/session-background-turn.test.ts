import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resetSubagentRegistryForTests,
  seedSubagentRunForReadTest,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "../infra/agent-run-registry.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../skills/runtime/run-usage.js";
import { findBackgroundableTurn } from "./session-background-turn.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "background-turn-"));

function skillFile(name: string, metadata: string) {
  const file = path.join(dir, name, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: test\n${metadata}---\n\n# ${name}\n`);
  return file;
}

function runUsing(runId: string, sessionKey: string, name: string, file: string) {
  registerAgentRunContext(runId, { sessionKey, projectSessionActive: true });
  recordRunSkillUsage({ runId, name, source: "workspace", activation: "read", skillFile: file });
}

afterEach(() => {
  consumeRunSkillUsage("run-workflow");
  consumeRunSkillUsage("run-instruction");
  resetAgentRunRegistryForTest();
  return resetSubagentRegistryForTests({ persist: false });
});

describe("findBackgroundableTurn", () => {
  it("offers only a running turn that uses a skill declared a workflow", () => {
    runUsing(
      "run-workflow",
      "agent:main:dashboard:a",
      "stock-check",
      skillFile("stock-check", 'metadata: { "openclaw": { "kind": "workflow" } }\n'),
    );
    runUsing(
      "run-instruction",
      "agent:main:dashboard:b",
      "concise-replies",
      skillFile("concise-replies", ""),
    );

    expect(findBackgroundableTurn({}, "dashboard:a")).toEqual({
      runId: "run-workflow",
      skillName: "stock-check",
      sessionKey: "agent:main:dashboard:a",
    });
    expect(findBackgroundableTurn({}, "agent:main:dashboard:b")).toBeUndefined();
  });

  it("does not move a turn that already reports to another chat", () => {
    runUsing(
      "run-workflow",
      "agent:main:dashboard:a",
      "stock-check",
      skillFile("stock-check", 'metadata: { "openclaw": { "kind": "workflow" } }\n'),
    );
    seedSubagentRunForReadTest({
      runId: "run-workflow",
      childSessionKey: "agent:main:dashboard:a",
      requesterSessionKey: "agent:main:dashboard:copy",
      requesterStorePath: dir,
      controllerStorePath: dir,
    });

    expect(findBackgroundableTurn({}, "agent:main:dashboard:a")).toBeUndefined();
  });
});
