import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { SkillTelemetrySource } from "../skills/types.js";
import type { SkillUsageMatch } from "./agent-tools.before-tool-call.diagnostics.js";
import { canonicalizePath } from "./utils/paths.js";

export type ToolSkillUse = {
  skillFile: string;
  skillName: string;
  skillSource?: SkillTelemetrySource;
};

type ToolSkillUseRecorder = (use: ToolSkillUse) => boolean;

const toolSkillUseScope = resolveGlobalSingleton(
  Symbol.for("openclaw.agentToolSkillUseScope"),
  () => new AsyncLocalStorage<ToolSkillUseRecorder>(),
);

export function createToolSkillUseRecorder(record: (match: SkillUsageMatch) => void) {
  let recordMatch: typeof record | undefined = record;
  const recorder: ToolSkillUseRecorder = (use) => {
    if (!recordMatch) {
      return false;
    }
    const skillFile = path.isAbsolute(use.skillFile)
      ? canonicalizePath(path.resolve(use.skillFile))
      : undefined;
    if (!skillFile || path.basename(skillFile) !== "SKILL.md") {
      throw new Error(`Skill usage needs an absolute SKILL.md path: ${use.skillFile}`);
    }
    recordMatch({
      skillFile,
      skillName: use.skillName,
      skillSource: use.skillSource ?? "unknown",
      activation: "read",
    });
    return true;
  };
  return {
    run: <T>(run: () => T): T => toolSkillUseScope.run(recorder, run),
    close: () => {
      recordMatch = undefined;
    },
  };
}

export function recordToolSkillUse(use: ToolSkillUse): boolean {
  return toolSkillUseScope.getStore()?.(use) ?? false;
}
