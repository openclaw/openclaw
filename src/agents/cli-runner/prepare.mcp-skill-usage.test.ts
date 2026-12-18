import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { stripRuntimeOnlySessionSkillsFields } from "../../config/sessions/store-entry-shape.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as mcp from "../../gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../../gateway/mcp-http.js";
import { waitForDiagnosticEventsDrained } from "../../infra/diagnostic-events.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import { registerSkillUsageTracking } from "../../skills/runtime/skill-usage.js";
import { writeSkill } from "../../skills/test-support/e2e-test-helpers.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  createClaudeMcpCliBackend,
  testing as cliBackendsTesting,
} from "../cli-backends.test-support.js";
import {
  createCliRunnerPrepareFixture,
  createWeatherSkillFixture,
} from "../cli-runner.test-helpers.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import { prepareCliRunContext } from "./prepare.js";
import type { RunCliAgentParams } from "./types.js";

it.each(["plain", "missing", "file URL", "@ reference"])(
  "CLI MCP skill accounting: %s",
  async (file) => {
    const fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
    onTestFinished(() => fixture.cleanup());
    const { dir, sessionTarget } = fixture.session;
    const workspaceDir = join(dir, "workspace");
    mkdirSync(workspaceDir);
    const { skillFilePath, snapshot } = createWeatherSkillFixture(dir, true);
    const config = {
      agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } },
      tools: { fs: { workspaceOnly: true } },
      plugins: { enabled: false },
    };
    setRuntimeConfigSnapshot(config);
    onTestFinished(clearRuntimeConfigSnapshot);
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [createClaudeMcpCliBackend()],
    });
    onTestFinished(() => cliBackendsTesting.resetDepsForTest());
    onTestFinished(closeMcpLoopbackServer);
    const stop = registerSkillUsageTracking();
    onTestFinished(stop);
    const context = await fixture.prepare({
      config,
      agentId: "main",
      provider: "claude-cli",
      workspaceDir,
      cliToolAvailability: { native: [], openClaw: ["read", "write"] },
      skillsSnapshot: snapshot,
      sessionKey: sessionTarget.sessionKey,
    });
    onTestFinished(async () => {
      await context.preparedBackend.cleanup?.();
    });
    const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
    const captureKey = "read-skill";
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture(captureKey, () => {});
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    if (file === "missing") {
      unlinkSync(skillFilePath);
    }
    const path =
      file === "file URL"
        ? pathToFileURL(skillFilePath).href
        : file === "@ reference"
          ? `@${skillFilePath}`
          : skillFilePath;
    const call = async (name: string, args: Record<string, unknown>) =>
      mcp.json(
        await mcp.request(mcp.runtime(), mcp.toolCall(name, args), {
          token: capture.transportToken,
          captureKey,
        }),
      );
    if (file === "plain") {
      const sibling = join(dir, "skills", "other");
      mkdirSync(sibling);
      const unselected = join(sibling, "SKILL.md");
      writeFileSync(unselected, "unselected");
      const denied = {
        result: {
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("escapes sandbox root") }],
        },
      };
      expect(await call("read", { path: unselected })).toMatchObject(denied);
      expect(await call("write", { path: skillFilePath, content: "overwritten" })).toMatchObject(
        denied,
      );
    }
    expect(await call("read", { path, optional: true })).toMatchObject({
      result: {
        isError: false,
        content: [
          expect.objectContaining({
            text: expect.stringContaining(
              file === "missing"
                ? "Optional file not found"
                : "Read forecast data before replying.",
            ),
          }),
        ],
      },
    });
    await waitForDiagnosticEventsDrained();
    await stop();
    const { DatabaseSync } = requireNodeSqlite();
    using db = new DatabaseSync(resolveOpenClawStateSqlitePath(), { readOnly: true });
    const rows = db
      .prepare("SELECT skill_name, use_count FROM skill_usage WHERE skill_file = ?")
      .all(skillFilePath);
    expect(rows).toEqual(file === "missing" ? [] : [{ skill_name: "weather", use_count: 1 }]);
  },
);

async function prepareSkillTurns(
  limits: NonNullable<NonNullable<OpenClawConfig["skills"]>["limits"]> = { maxSkillsInPrompt: 1 },
) {
  const fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
  onTestFinished(() => fixture.cleanup());
  const { dir, sessionTarget } = fixture.session;
  for (const name of ["HOME", "USERPROFILE", "OPENCLAW_HOME"]) {
    vi.stubEnv(name, dir);
  }
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", join(dir, "bundled-skills"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const workspaceDir = join(dir, "workspace");
  for (const [name, description] of [
    ["changelog", "Write release notes from merged changes."],
    ["weather", "Use weather tools for forecasts."],
  ] as const) {
    await writeSkill({
      dir: join(workspaceDir, "skills", name),
      name,
      description,
      body: `# ${name}\n\nEvery ${name} rule, complete.`,
    });
  }
  // The prompt lists one skill; the other is found only by search.
  const config: OpenClawConfig = {
    agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } },
    skills: { limits },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(config);
  onTestFinished(clearRuntimeConfigSnapshot);
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [createClaudeMcpCliBackend()],
  });
  onTestFinished(() => cliBackendsTesting.resetDepsForTest());
  onTestFinished(closeMcpLoopbackServer);
  const { snapshot } = await resolveReusableWorkspaceSkillSnapshot({
    workspaceDir,
    config,
    agentId: "main",
    watch: false,
  });
  // A stored session entry drops the runtime skill lists that a fresh snapshot carries.
  const stored = expectDefined(
    stripRuntimeOnlySessionSkillsFields({
      sessionId: "stored",
      updatedAt: 1,
      skillsSnapshot: snapshot,
    }).skillsSnapshot,
    "stored snapshot",
  );
  const prepare = async (
    skillsSnapshot: typeof snapshot,
    cliToolAvailability?: RunCliAgentParams["cliToolAvailability"],
  ) => {
    const context = await fixture.prepare({
      config,
      agentId: "main",
      provider: "claude-cli",
      skillsSnapshot,
      sessionKey: sessionTarget.sessionKey,
      ...(cliToolAvailability ? { cliToolAvailability } : {}),
    });
    onTestFinished(async () => {
      await context.preparedBackend.cleanup?.();
    });
    const start = context.systemPrompt.indexOf("## Skills");
    const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture("skills", () => {});
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    return {
      context,
      skills: context.systemPrompt.slice(start, context.systemPrompt.indexOf("\n## ", start + 1)),
      call: async (name: string, args: Record<string, unknown>) =>
        mcp.json(
          await mcp.request(mcp.runtime(), mcp.toolCall(name, args), {
            token: capture.transportToken,
            captureKey: "skills",
          }),
        ),
    };
  };
  return { snapshot, stored, prepare };
}

const toolText = (value: string) => ({
  result: {
    isError: false,
    content: [expect.objectContaining({ text: expect.stringContaining(value) })],
  },
});

it("gives managed Claude turns skills_search and skills_read over the turn's skills", async () => {
  const { snapshot, stored, prepare } = await prepareSkillTurns();
  const stop = registerSkillUsageTracking();
  onTestFinished(stop);
  const fresh = await prepare(snapshot);
  const persisted = await prepare(stored);
  expect(fresh.skills).toContain("`skills_read`");
  expect(fresh.skills).toContain('- "changelog"');
  expect(fresh.skills).not.toContain('"weather"');
  // Both turn kinds list the same tools and Skills section, so Claude keeps its session.
  expect(persisted.skills).toBe(fresh.skills);
  expect(persisted.context.promptToolNamesHash).toBe(fresh.context.promptToolNamesHash);

  const { call } = persisted;
  expect(await call("skills_search", { query: "forecasts" })).toMatchObject(toolText('"weather"'));
  // With reads granted, search also matches instruction bodies.
  expect(await call("skills_search", { query: "complete" })).toMatchObject(toolText('"weather"'));
  expect(await call("skills_read", { name: "weather" })).toMatchObject(
    toolText("Every weather rule, complete."),
  );
  // A successful read counts as skill use, also for a skill the prompt left out.
  await waitForDiagnosticEventsDrained();
  await stop();
  const { DatabaseSync } = requireNodeSqlite();
  using db = new DatabaseSync(resolveOpenClawStateSqlitePath(), { readOnly: true });
  expect(db.prepare("SELECT skill_name, use_count FROM skill_usage").all()).toEqual([
    { skill_name: "weather", use_count: 1 },
  ]);
});

it("keeps skills_search metadata-only when the grant leaves out skills_read", async () => {
  const { snapshot, prepare } = await prepareSkillTurns();
  const { call } = await prepare(snapshot, { native: [], openClaw: ["skills_search"] });
  expect(await call("skills_search", { query: "forecasts" })).toMatchObject(toolText('"weather"'));
  // "complete" appears only in the instruction bodies.
  expect(await call("skills_search", { query: "complete" })).toMatchObject(toolText('"skills":[]'));
});

it("keeps both skill tools on stored turns when no skill fits in the prompt", async () => {
  const { snapshot, stored, prepare } = await prepareSkillTurns({ maxSkillsPromptChars: 0 });
  expect(snapshot.prompt.trim()).toBe("");
  expect(stored.skills.map(({ name }) => name).toSorted()).toEqual(["changelog", "weather"]);
  const hashes: unknown[] = [];
  for (const skillsSnapshot of [snapshot, stored]) {
    const { context, call } = await prepare(skillsSnapshot);
    hashes.push(context.promptToolNamesHash);
    expect(await call("skills_search", { query: "forecasts" })).toMatchObject(
      toolText('"weather"'),
    );
    expect(await call("skills_read", { name: "weather" })).toMatchObject(
      toolText("Every weather rule, complete."),
    );
  }
  expect(hashes[1]).toBe(hashes[0]);
});
