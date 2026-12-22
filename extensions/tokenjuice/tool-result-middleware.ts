import process from "node:process";
import type {
  AgentToolResultMiddleware,
  AgentToolResultMiddlewareEvent,
  OpenClawAgentToolResult,
} from "openclaw/plugin-sdk/agent-harness";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createTokenjuiceOpenClawEmbeddedExtension } from "./runtime-api.js";

const shellToolNames = new Set(["exec", "bash", "gateway_exec", "node_exec"]);
const retainedRuleScopes = new Set<string>();
const maxReducerInputLength = 256 * 1024;
const maxWhitespaceWork = 3_000_000;
const maxWhitespaceRunLength = 512;
const minPotentiallyOverBudgetRunLength = Math.min(
  maxWhitespaceRunLength,
  Math.floor(maxWhitespaceWork / maxReducerInputLength) + 1,
);
const potentiallyOverBudgetWhitespaceRun = new RegExp(
  String.raw`\s`.repeat(minPotentiallyOverBudgetRunLength),
  "u",
);
const ansiEscape = new RegExp(
  String.raw`\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*(?:[@-~]|$)|[@-Z\\^_]|(?![\x1b[\]]))`,
  "y",
);

function exceedsReducerBudget(content: OpenClawAgentToolResult["content"], aggregated: unknown) {
  let text: string;
  if (typeof aggregated === "string") {
    text = aggregated;
  } else {
    const blocks: string[] = [];
    let length = 0;
    for (const block of content) {
      if (block.type === "text") {
        length += block.text.length + 1;
        if (length > maxReducerInputLength) {
          return true;
        }
        blocks.push(block.text);
      }
    }
    text = blocks.join("\n");
  }
  if (text.length > maxReducerInputLength) {
    return true;
  }

  if (!text.includes("\x1b") && !potentiallyOverBudgetWhitespaceRun.test(text)) {
    return false;
  }

  let ansiEnd = 0;
  let ansiWhitespaceRun = 0;
  let whitespaceRun = 0;
  let whitespaceWork = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 27 && index >= ansiEnd) {
      ansiEscape.lastIndex = index;
      if (!ansiEscape.test(text)) {
        return true;
      }
      ansiEnd = ansiEscape.lastIndex;
    }

    const insideAnsi = index < ansiEnd;
    const whitespace =
      code === 32 ||
      (code >= 9 && code <= 13 && code !== 10) ||
      code === 0xa0 ||
      code === 0xfeff ||
      (code >= 0x1680 && code <= 0x3000 && /\s/u.test(text.charAt(index)));
    if (!whitespace) {
      if (insideAnsi) {
        ansiWhitespaceRun = 0;
      } else {
        whitespaceRun = 0;
      }
      continue;
    }
    const run = insideAnsi ? ++ansiWhitespaceRun : ++whitespaceRun;
    whitespaceWork += 2 * run - 1;
    if (run >= maxWhitespaceRunLength || whitespaceWork > maxWhitespaceWork) {
      return true;
    }
  }
  return false;
}

type TokenjuiceToolResultHandler = (
  event: {
    toolName: string;
    input: Record<string, unknown>;
    content: OpenClawAgentToolResult["content"];
    details: unknown;
    isError?: boolean;
  },
  ctx: { cwd: string },
) => Promise<Partial<OpenClawAgentToolResult> | void> | Partial<OpenClawAgentToolResult> | void;

function normalizeDetails(
  event: AgentToolResultMiddlewareEvent,
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (event.toolName !== "exec" && event.toolName !== "bash") {
    return details;
  }
  const metadata = { ...details };
  delete metadata.aggregated;
  if (typeof metadata.status === "string" && metadata.status.trim()) {
    return metadata;
  }
  const rawExitCode = metadata.exitCode;
  const failed =
    event.isError === true ||
    metadata.ok === false ||
    metadata.success === false ||
    metadata.timedOut === true ||
    Boolean(metadata.error) ||
    (typeof rawExitCode === "number" && Number.isFinite(rawExitCode) && rawExitCode !== 0);
  metadata.status = failed ? "failed" : "completed";
  if (typeof rawExitCode !== "number" || !Number.isFinite(rawExitCode)) {
    // Tokenjuice keeps failed output intact when no exit code was observed.
    metadata.exitCode = failed ? null : 0;
  }
  return metadata;
}

export function createTokenjuiceAgentToolResultMiddleware(
  logger: Pick<PluginLogger, "warn">,
): AgentToolResultMiddleware {
  let handler: TokenjuiceToolResultHandler | undefined;
  let warned = false;
  createTokenjuiceOpenClawEmbeddedExtension()({
    on(event, registeredHandler) {
      if (event === "tool_result") {
        handler = registeredHandler as TokenjuiceToolResultHandler;
      }
    },
  });

  return async (event) => {
    const { args, result: current, toolName } = event;
    if (
      !handler ||
      !shellToolNames.has(toolName) ||
      "code" in args ||
      typeof args.command !== "string" ||
      !args.command.trim()
    ) {
      return undefined;
    }
    const originalDetails = isRecord(current.details) ? current.details : undefined;
    if (
      originalDetails?.timedOut === true ||
      originalDetails?.noOutputTimedOut === true ||
      isRecord(originalDetails?.spill)
    ) {
      return undefined;
    }
    const details = normalizeDetails(event, originalDetails);
    if (
      (details?.status !== "completed" && details?.status !== "failed") ||
      exceedsReducerBudget(current.content, details.aggregated)
    ) {
      return undefined;
    }
    const { workdir } = args;
    const detailsCwd = details.cwd;
    const cwd =
      typeof workdir === "string" && workdir.trim()
        ? workdir
        : typeof detailsCwd === "string" && detailsCwd.trim()
          ? detailsCwd
          : event.cwd?.trim()
            ? event.cwd
            : process.cwd();
    try {
      let next;
      try {
        next = await handler(
          { toolName, input: args, content: current.content, details, isError: event.isError },
          { cwd },
        );
      } finally {
        retainedRuleScopes.add(cwd);
        if (retainedRuleScopes.size >= 128) {
          const { clearRuleCache } = await import("tokenjuice");
          clearRuleCache();
          retainedRuleScopes.clear();
        }
      }
      if (!next) {
        return undefined;
      }
      const nextDetails = next.details ?? details;
      return {
        result: Object.assign({}, current, {
          content: next.content ?? current.content,
          details:
            next.content && isRecord(nextDetails)
              ? {
                  ...nextDetails,
                  aggregated: next.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n"),
                }
              : nextDetails,
        }),
      };
    } catch {
      if (!warned) {
        warned = true;
        logger.warn("Tokenjuice could not compact shell output; keeping the original result.");
      }
      return undefined;
    }
  };
}
