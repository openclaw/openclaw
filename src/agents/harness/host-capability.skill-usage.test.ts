import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../../infra/diagnostic-events.js";
import { registerSkillUsageTracking } from "../../skills/runtime/skill-usage.js";
import { createCanonicalFixtureSkill } from "../../skills/test-support/test-helpers.js";
import type { SkillSnapshot } from "../../skills/types.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { wrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { createReadTool } from "../sessions/tools/read.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

const skillName = "daily-brief";
let state: OpenClawTestState;
let skillFile: string;
let skillsSnapshot: SkillSnapshot;
let unregisterUsage: ReturnType<typeof registerSkillUsageTracking>;
let fixture: Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>>;

beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "native-skill-usage-", applyEnv: true });
  resetDiagnosticEventsForTest();
  setDiagnosticsEnabledForProcess(false);
  skillFile = await state.writeText("skills/daily-brief/SKILL.md", "# Daily brief\n");
  unregisterUsage = registerSkillUsageTracking({ env: state.env });
  skillsSnapshot = {
    prompt: "",
    skills: [{ name: skillName }],
    resolvedSkills: [
      createCanonicalFixtureSkill({
        name: skillName,
        description: "Daily brief",
        filePath: skillFile,
        baseDir: path.dirname(skillFile),
        source: "workspace",
      }),
    ],
  };
  fixture = await createAdmittedHostCapabilityTestFixture({
    runId: "native-skill-usage-run",
    agentId: "main",
    workspaceDir: state.workspaceDir,
    cwd: state.workspaceDir,
    config: { plugins: { enabled: false } },
    abortSignal: new AbortController().signal,
    skillsSnapshot,
  });
});

afterEach(async () => {
  fixture.closeHost();
  fixture.closeAdmission();
  await waitForDiagnosticEventsDrained();
  await unregisterUsage();
  resetDiagnosticEventsForTest();
  await state.cleanup();
  closeOpenClawStateDatabaseForTest();
});

function recordNativeSkillUse(use: {
  path: string;
  activation?: "command" | "read";
  cwd?: string;
  toolCallId?: string;
}) {
  const record = fixture.hostCapabilities.recordNativeSkillUse;
  if (!record) {
    throw new Error("expected host capabilities to record native skill uses");
  }
  record({ toolName: "bash", activation: "read", ...use });
}

async function expectUsage(count: number) {
  await waitForDiagnosticEventsDrained();
  await unregisterUsage();
  const rows = openOpenClawStateDatabase({ env: state.env })
    .db.prepare(
      "SELECT skill_file, skill_name, skill_source, use_count, last_agent_id FROM skill_usage",
    )
    .all();
  expect(rows).toEqual(
    count === 0
      ? []
      : [
          {
            skill_file: skillFile,
            skill_name: skillName,
            skill_source: "workspace",
            use_count: count,
            last_agent_id: "main",
          },
        ],
  );
}

it("records a native read of a known skill file", async () => {
  recordNativeSkillUse({ path: skillFile, toolCallId: "cmd-1" });
  await expectUsage(1);
});

it("counts each native read", async () => {
  recordNativeSkillUse({ path: skillFile, toolCallId: "cmd-1" });
  recordNativeSkillUse({ path: skillFile, toolCallId: "cmd-2" });
  await expectUsage(2);
});

it("resolves a relative native read against the command working directory", async () => {
  recordNativeSkillUse({ path: "SKILL.md", cwd: path.dirname(skillFile), toolCallId: "cmd-1" });
  await expectUsage(1);
});

it("ignores a native read of a file that is not a known skill", async () => {
  const other = await state.writeText("notes/SKILL.md", "Not a skill\n");
  recordNativeSkillUse({ path: other, toolCallId: "cmd-1" });
  await expectUsage(0);
});

it("does not record after the host capabilities are closed", async () => {
  fixture.closeHost();
  recordNativeSkillUse({ path: skillFile, toolCallId: "cmd-1" });
  await expectUsage(0);
});

it("counts a skill selected for the turn once when it is also read", async () => {
  recordNativeSkillUse({ path: skillFile, activation: "command", toolCallId: "turn-1" });
  recordNativeSkillUse({ path: skillFile, toolCallId: "cmd-1" });
  await expectUsage(1);
});

it("counts a read through the read tool after a selection in the same run once", async () => {
  recordNativeSkillUse({ path: skillFile, activation: "command", toolCallId: "turn-1" });
  const read = wrapToolWithBeforeToolCallHook(createReadTool(state.workspaceDir), {
    agentId: "main",
    runId: "native-skill-usage-run",
    workspaceDir: state.workspaceDir,
    skillsSnapshot,
  });
  await read.execute("read-1", { path: skillFile });
  await expectUsage(1);
});
