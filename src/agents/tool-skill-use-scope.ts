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
type ToolFileReadRecorder = (filePath: string) => boolean;

const toolSkillUseScope = resolveGlobalSingleton(
  Symbol.for("openclaw.agentToolSkillUseScope"),
  () => new AsyncLocalStorage<ToolSkillUseRecorder>(),
);

const toolFileReadScope = resolveGlobalSingleton(
  Symbol.for("openclaw.agentToolFileReadScope"),
  () => new AsyncLocalStorage<ToolFileReadRecorder>(),
);

export function createToolSkillUseRecorder(
  record: (match: SkillUsageMatch) => void,
  matchFileRead?: (filePath: string) => SkillUsageMatch | undefined,
) {
  let recordMatch: typeof record | undefined = record;
  let matchRead = matchFileRead;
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
  const fileReadRecorder: ToolFileReadRecorder = (filePath) => {
    const match = recordMatch && matchRead?.(filePath);
    if (!match) {
      return false;
    }
    recordMatch?.(match);
    return true;
  };
  return {
    run: <T>(run: () => T): T =>
      toolSkillUseScope.run(recorder, () => toolFileReadScope.run(fileReadRecorder, run)),
    close: () => {
      recordMatch = undefined;
      matchRead = undefined;
    },
  };
}

export function recordToolSkillUse(use: ToolSkillUse): boolean {
  return toolSkillUseScope.getStore()?.(use) ?? false;
}

export function recordToolFileRead(filePath: string): boolean {
  return toolFileReadScope.getStore()?.(filePath) ?? false;
}
