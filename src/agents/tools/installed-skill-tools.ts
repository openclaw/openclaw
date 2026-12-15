import { randomBytes } from "node:crypto";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { LruCache } from "../../infra/lru-cache.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import {
  bindAgentToolAvailability,
  getAgentToolAvailabilityBinding,
  type AgentToolAvailabilityBinding,
} from "../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import {
  MAX_SKILL_INSTRUCTION_BYTES,
  readInstalledSkill,
  searchInstalledSkills,
  type InstalledSkill,
} from "../installed-skill-catalog.js";
import { addMcpReadReferences } from "../mcp-content.js";
import {
  formatSkillInstructions,
  rememberSkillInstructionDelivery,
  type SkillInstructionResult,
} from "../skill-instruction-result.js";
import {
  resolveToolResultBudget,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "../tool-result-limits.js";
import {
  asToolParamsRecord,
  jsonResult,
  readNumberParam,
  readToolStringParam,
  type AnyAgentTool,
} from "./common.js";

const SkillsSearchSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 1000 }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
});
const SkillsReadSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  relativePath: Type.Optional(Type.String({ minLength: 1 })),
});

export function formatSkillInstructionsForModel(
  instructions: SkillInstructionResult,
  budget: ToolResultBudget | undefined,
  readCallable: boolean,
): { text: string; whole: boolean } {
  const text = formatSkillInstructions(instructions);
  if (!budget || instructions.relativePath !== undefined || toolResultFitsBudget(text, budget)) {
    return { text, whole: true };
  }
  const lines = instructions.content.split("\n");
  const header = formatSkillInstructions({ ...instructions, content: "" });
  const render = (shown: number) => {
    const notice = readCallable
      ? `[Skill instructions incomplete: showing lines 1-${shown} of ${lines.length}. Before acting, read the rest with read(${JSON.stringify({ path: instructions.location, offset: shown + 1 })}) and follow each continuation until the end.]`
      : `[Skill instructions incomplete: showing lines 1-${shown} of ${lines.length}. Before acting, read the rest of ${instructions.location} from line ${shown + 1} with an available file tool. If none can read it, tell the user that this skill is too large to load and should move detail into references/ files.]`;
    return `${header}${lines.slice(0, shown).join("\n")}\n\n${notice}`;
  };
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (toolResultFitsBudget(render(middle), budget)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { text: render(low), whole: false };
}

const MAX_SCRIBE_READS = 16;

export function createScribeReads(
  assertCurrent: (() => void) | undefined,
  bindings: Readonly<Record<string, unknown>> | undefined,
) {
  if (!bindings?.scribeReaders && bindings?.knowledge_scribe !== "source") {
    return undefined;
  }
  const files = new LruCache<{
    filename: string;
    content: string;
    mcpTool?: string;
    mcpServer?: string;
  }>(MAX_SCRIBE_READS, {
    maxBytes: MAX_SCRIBE_READS * MAX_SKILL_INSTRUCTION_BYTES,
    sizeOf: (read) => Buffer.byteLength(read.content),
  });
  return {
    source: bindings.knowledge_scribe === "source" && bindings.scribeReaders === undefined,
    remember(relativePath: string, content: string, mcpTool?: string, mcpServer?: string) {
      assertCurrent?.();
      const ref = randomBytes(12).toString("hex");
      files.set(ref, { filename: path.basename(relativePath), content, mcpTool, mcpServer });
      return ref;
    },
    resolve(this: void, ref: string) {
      assertCurrent?.();
      return files.get(ref);
    },
    clear() {
      files.clear();
    },
  };
}

export const harnessScribeReads = new WeakMap<object, ReturnType<typeof createScribeReads>>();

export function bindScribeConnectionRead(
  tool: AnyAgentTool,
  reads: ReturnType<typeof createScribeReads>,
): AnyAgentTool {
  if (!reads) {
    return tool;
  }
  const mcp = reads.source ? getPluginToolMeta(tool)?.mcp : undefined;
  if (reads.source && (mcp?.operation !== "tool" || mcp.node || mcp.toolName !== "notion-fetch")) {
    return tool;
  }
  return copyAgentToolMetadata(tool, {
    ...tool,
    execute: async (id, args, signal, update) => {
      const result = await tool.execute(id, args, signal, update);
      signal?.throwIfAborted();
      let remaining = MAX_SCRIBE_READS;
      const limit = (reads.source ? MAX_SCRIBE_READS : 1) * MAX_SKILL_INSTRUCTION_BYTES;
      return addMcpReadReferences(
        result,
        (text) => {
          if (!remaining || Buffer.byteLength(text) > limit) {
            return undefined;
          }
          remaining--;
          return reads.remember(tool.name + ".txt", text, mcp?.toolName, mcp?.serverName);
        },
        reads.source,
      );
    },
  });
}

export function createInstalledSkillTools(
  skills: readonly InstalledSkill[],
  options?: {
    modelContextWindowTokens?: number;
    scribeReaders?: unknown;
    reads?: ReturnType<typeof createScribeReads>;
  },
): AnyAgentTool[] {
  if (skills.length === 0) {
    return [];
  }
  const budget = resolveToolResultBudget(options?.modelContextWindowTokens);
  let readCallable = false;
  let reads: ReturnType<typeof createScribeReads>;
  const readerBinding: AgentToolAvailabilityBinding = {
    prepare(_tool, callableTools) {
      readCallable = callableTools.has("read");
      reads =
        callableTools.has("skills_read") && callableTools.has("knowledge_attach")
          ? options?.reads
          : undefined;
      if (!reads) {
        options?.reads?.clear();
      }
    },
  };
  let readAuthority: object | undefined;
  return [
    bindAgentToolAvailability<AnyAgentTool>(
      {
        name: "skills_search",
        label: "Search Installed Skills",
        description:
          "Find relevant installed, eligible skills by task or exact name, including skills omitted from the prompt directory. Searches names and descriptions, plus bounded instruction text when skill reads are allowed. Returns metadata only; coverage reports any incomplete body indexing. Read the selected skill's whole instructions before applying it. Does not search ClawHub or install anything.",
        parameters: SkillsSearchSchema,
        execute: async (_id, args, signal) => {
          signal?.throwIfAborted();
          const params = asToolParamsRecord(args);
          const authority = readAuthority;
          return jsonResult(
            await searchInstalledSkills(
              skills,
              readToolStringParam(params, "query", { required: true }),
              readNumberParam(params, "limit"),
              signal,
              () => authority !== undefined && readAuthority === authority,
            ),
          );
        },
      },
      {
        prepare(_tool, callableTools) {
          const reader = callableTools.get("skills_read");
          if (reader && getAgentToolAvailabilityBinding(reader) === readerBinding) {
            readAuthority ??= {};
          } else {
            readAuthority = undefined;
          }
        },
      },
    ),
    bindAgentToolAvailability<AnyAgentTool>(
      {
        name: "skills_read",
        label: "Read Installed Skill",
        description:
          "Load complete SKILL.md instructions for an exact installed skill name; search is not required first. Optional relativePath reads a UTF-8 text companion (up to 256 KiB) inside a local skill directory. Restricted placements are instruction-only. Does not execute files or grant command permissions.",
        parameters: SkillsReadSchema,
        execute: async (_id, args, signal) => {
          const params = asToolParamsRecord(args);
          const name = readToolStringParam(params, "name", { required: true });
          const relativePath = readToolStringParam(params, "relativePath", {
            required: params.relativePath !== undefined || params.relative_path !== undefined,
            trim: false,
          });
          const readers = options?.scribeReaders;
          if (readers !== undefined) {
            const skill = skills.find((candidate) => candidate.name === name);
            if (
              !skill ||
              !isRecord(readers) ||
              !Array.isArray(readers.skills) ||
              !readers.skills.includes(name)
            ) {
              throw new Error("This skill was not approved for the scribe.");
            }
            if (isRecord(readers.clawhub)) {
              const link = await skill.clawhubLink?.();
              if (
                !link ||
                link.slug !== readers.clawhub.slug ||
                link.registry !== readers.clawhub.registry
              ) {
                throw new Error(
                  "This skill is no longer installed from the approved ClawHub source.",
                );
              }
            } else if (!skill.pluginId || readers.pluginId !== skill.pluginId) {
              throw new Error("This skill is no longer provided by the approved plugin.");
            }
          }
          const activeReads = reads;
          const instructions = await readInstalledSkill(skills, name, signal, relativePath);
          const { text, whole } = formatSkillInstructionsForModel(
            instructions,
            budget,
            readCallable,
          );
          const result = {
            content: [{ type: "text" as const, text }],
            details: instructions,
          };
          if (
            whole &&
            activeReads &&
            activeReads === reads &&
            (relativePath || !instructions.content.includes("\uFFFD"))
          ) {
            signal?.throwIfAborted();
            const readRef = activeReads.remember(relativePath ?? "SKILL.md", instructions.content);
            result.content.push({ type: "text", text: JSON.stringify({ readRef }) });
          }
          if (
            relativePath === undefined &&
            whole &&
            skills.find((skill) => skill.name === name)?.instructionDelivery !== "forwarded"
          ) {
            rememberSkillInstructionDelivery(result, instructions.content);
          }
          return result;
        },
      },
      readerBinding,
    ),
  ];
}
