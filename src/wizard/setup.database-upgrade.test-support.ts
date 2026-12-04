import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { OnboardOptions } from "../commands/onboard-types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import type { RuntimeEnv } from "../runtime.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-schema-versions.js";
import type { WizardPrompter } from "./prompts.js";

export function registerUpgradeTest(
  makeCaseDir: (prefix: string) => Promise<string>,
  readExistingModel: () => void,
  runWizard: (
    options: OnboardOptions,
    runtime: RuntimeEnv | undefined,
    prompter: WizardPrompter,
  ) => Promise<void>,
  persistedWizardConfigs: () => OpenClawConfig[],
) {
  it("leaves the saved configuration alone when the existing agent needs migration", async () => {
    const stateDir = await makeCaseDir("old-agent-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    await fs.mkdir(agentDir, { recursive: true });
    {
      using db = openNodeSqliteDatabase(path.join(agentDir, "openclaw-agent.sqlite"));
      const previousVersion = OPENCLAW_AGENT_SCHEMA_VERSION - 1;
      db.exec(
        "CREATE TABLE schema_meta(meta_key TEXT, role TEXT, schema_version INTEGER, agent_id TEXT);" +
          `INSERT INTO schema_meta VALUES ('primary','agent',${previousVersion},'main'); PRAGMA user_version=${previousVersion}`,
      );
    }
    readExistingModel();
    const prompter = createWizardPrompter({
      text: vi.fn(async ({ initialValue }) => initialValue ?? ""),
    });
    await runWizard({ mode: "local" }, undefined, prompter);
    expect(persistedWizardConfigs()).toEqual([]);
    expect(prompter.outro).toHaveBeenCalledWith(expect.stringContaining("doctor --fix"));
  });
}
