import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveQaReadPathToCwd } from "openclaw/plugin-sdk/qa-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isScalar, LineCounter, parseDocument } from "yaml";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import {
  findQaMissionInstruction,
  missionFromPackRead,
  modelSwitchPackPath,
} from "./model-switch-mission.js";
import { projectQaToolActivity } from "./tool-activity.js";

/** Read the candidate pack mounted at workspace/repo, including its source location. */
export async function readModelSwitchMission(repoRoot: string) {
  const source = await fs.readFile(path.join(repoRoot, "qa/scenarios/index.yaml"), "utf8");
  const lineCounter = new LineCounter();
  const document = parseDocument(source, { lineCounter });
  const kickoff = document.getIn(["pack", "kickoffTask"], true);
  if (!isScalar(kickoff) || typeof kickoff.value !== "string" || !kickoff.range) {
    throw new Error("The candidate scenario pack is missing pack.kickoffTask");
  }
  const mission = findQaMissionInstruction(kickoff.value);
  if (!mission) {
    throw new Error("The candidate kickoff task is missing a QA mission instruction");
  }
  const start = lineCounter.linePos(kickoff.range[0]).line;
  const physical = findQaMissionInstruction(source.slice(kickoff.range[0], kickoff.range[1]));
  if (physical?.text === mission.text) {
    return { instruction: mission.text, line: start + physical.heading, limit: physical.count };
  }
  // Folded or escaped YAML needs its scalar header and continuation lines to decode.
  return {
    instruction: mission.text,
    line: start,
    limit: lineCounter.linePos(kickoff.range[1] - 1).line - start + 1,
  };
}

export function hasModelSwitchReadEvidence(
  events: readonly unknown[],
  alternateStart: number,
  workspaceDir: string,
  mission: string,
): boolean {
  // Code Mode's store survives a turn even when the conversation history does not.
  if (
    events.some(
      (event) =>
        isRecord(event) &&
        event.type === "custom" &&
        event.customType === "openclaw.code-mode-store" &&
        isRecord(event.data) &&
        isRecord(event.data.set) &&
        Object.keys(event.data.set).length > 0,
    )
  ) {
    return false;
  }
  const calls = projectQaToolActivity(events).filter(
    (call) => call.kind === "tool" && call.successful,
  );
  const reads = calls.filter((call) => call.toolName === "read");
  if (
    !reads.some((call) => {
      if (call.callIndex < alternateStart || !call.result) {
        return false;
      }
      const limit =
        isRecord(call.input) && typeof call.input.limit === "number" ? call.input.limit : undefined;
      const text = extractGatewayMessageText(call.result);
      return text === mission || missionFromPackRead(text, limit) === mission;
    })
  ) {
    return false;
  }
  const pack = path.resolve(workspaceDir, modelSwitchPackPath);
  return calls.every((call) => {
    const input = isRecord(call.input) ? call.input : undefined;
    if (call.toolName === "read") {
      const file = input?.path ?? input?.file_path;
      if (typeof file !== "string") {
        return false;
      }
      const candidate = resolveQaReadPathToCwd(file, workspaceDir);
      if (candidate === pack) {
        return true;
      }
      try {
        return realpathSync(candidate) === realpathSync(pack);
      } catch {
        return false;
      }
    }
    if (call.toolName === "tool_search") {
      return true;
    }
    const target = typeof input?.id === "string" ? input.id.trim() : undefined;
    return (
      (target === "read" || target === "openclaw:core:read") &&
      (call.toolName === "tool_describe" ||
        (call.toolName === "dispatch_action" &&
          Boolean(call.toolCallId) &&
          reads.some((read) => read.parentToolCallId === call.toolCallId)))
    );
  });
}
