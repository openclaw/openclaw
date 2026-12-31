import "../test-utils/prepare-compiled-subprocesses.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { usePreparedGatewayShellPath } from "../infra/gateway-shell-path.test-support.js";
import { registerSkillUsageTracking } from "../skills/runtime/skill-usage.js";
import { createCanonicalFixtureSkill } from "../skills/test-support/test-helpers.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { fullGatewayExec } from "./bash-tools.lifecycle.test-support.js";

usePreparedGatewayShellPath();

const skillName = "daily-brief";
let testState: OpenClawTestState;
let skillFile: string;
let skillDir: string;
let unregisterUsage: ReturnType<typeof registerSkillUsageTracking>;

beforeEach(async () => {
  vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "0");
  testState = await createOpenClawTestState({ prefix: "skill-usage-exec-", applyEnv: true });
  resetDiagnosticEventsForTest();
  setDiagnosticsEnabledForProcess(false);
  skillFile = await testState.writeText("skills/daily-brief/SKILL.md", "# Daily brief\n");
  skillDir = path.dirname(skillFile);
  unregisterUsage = registerSkillUsageTracking({ env: testState.env });
});

afterEach(async () => {
  await waitForDiagnosticEventsDrained();
  await unregisterUsage();
  resetDiagnosticEventsForTest();
  await testState.cleanup();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

function createExec() {
  return wrapToolWithBeforeToolCallHook(
    createExecTool({
      ...fullGatewayExec,
      bypassHostApprovalFloors: true,
      scopeKey: "skill-usage-exec",
      cwd: testState.workspaceDir,
    }),
    {
      agentId: "main",
      runId: "skill-usage-exec-run",
      workspaceDir: testState.workspaceDir,
      skillsSnapshot: {
        prompt: "",
        skills: [{ name: skillName }],
        resolvedSkills: [
          createCanonicalFixtureSkill({
            name: skillName,
            description: "Daily brief",
            filePath: skillFile,
            baseDir: skillDir,
            source: "workspace",
          }),
        ],
      },
    },
  );
}

async function expectUsage(count: number) {
  await waitForDiagnosticEventsDrained();
  await unregisterUsage();
  const rows = openOpenClawStateDatabase({ env: testState.env })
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

it.each([
  ["an absolute cat", () => ({ command: `cat ${skillFile}` })],
  ["a relative read in the workdir", () => ({ command: "head -n 1 SKILL.md", workdir: skillDir })],
  ["a read after cd", () => ({ command: `cd ${skillDir} && sed -n 1p SKILL.md` })],
  ["a repeated operand once", () => ({ command: `cat ${skillFile} ${skillFile}` })],
])("counts %s as one skill use", async (_label, args) => {
  const result = await createExec().execute("exec-read", args());
  expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
  await expectUsage(1);
});

it("counts each successful exec read", async () => {
  const exec = createExec();
  await exec.execute("exec-read-1", { command: `cat ${skillFile}` });
  await exec.execute("exec-read-2", { command: `cat ${skillFile}` });
  await expectUsage(2);
});

it.each([
  ["a command that exits non-zero", () => `cat ${skillFile}; exit 3`],
  ["a search", () => `grep Daily ${skillFile}`],
  ["a listing", () => `ls ${skillDir}`],
  ["a read of another file", () => `cat ${path.join(skillDir, "..", "notes.md")} || true`],
])("does not count %s", async (_label, command) => {
  await createExec().execute("exec-other", { command: command() });
  await expectUsage(0);
});

it("does not count a skipped read when a later command succeeds", async () => {
  const result = await createExec().execute("exec-skipped", {
    command: `false && cat ${skillFile}; true`,
  });
  expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
  await expectUsage(0);
});
