import path from "node:path";
import { assertNoSymlinkParents } from "@openclaw/fs-safe/advanced";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { root } from "../../infra/fs-safe.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { resolveClaudeCliProjectDirForWorkspace } from "../command/claude-cli-project-dir.js";
import { normalizeUsage, type NormalizedUsage } from "../usage.js";

/** Only a local, provider-owned terminal receipt can select a child file. Never follow a path from a hook. */
export async function readClaudeChildUsage(
  { nativeSessionId: sessionId, runs }: NonNullable<CliOutput["childRuns"]>,
  project: Parameters<typeof resolveClaudeCliProjectDirForWorkspace>[0],
) {
  const calls: { model: string; usage: NormalizedUsage }[] = [];
  let incomplete = runs.includes(null) || runs.length > 128;
  if (!sessionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
    return { calls, incomplete: true };
  }
  const groups = new Map<string, Map<string, number>>();
  for (const run of runs.slice(0, 128)) {
    if (!run) {
      continue;
    }
    const [agent, prompt] = run;
    const prompts = groups.get(agent) ?? new Map<string, number>();
    prompts.set(prompt, (prompts.get(prompt) ?? 0) + 1);
    groups.set(agent, prompts);
  }
  const seen = new Set<string>();
  let budget = 32 * 1024 * 1024;
  try {
    const dir = path.join(resolveClaudeCliProjectDirForWorkspace(project), sessionId, "subagents");
    await assertNoSymlinkParents({
      rootDir: path.parse(dir).root,
      targetPath: dir,
      requireDirectories: true,
    });
    const safe = await root(dir, { symlinks: "reject", hardlinks: "reject" });
    for (const [agent, prompts] of groups) {
      const file =
        budget > 0 &&
        (await safe
          .read("agent-" + agent + ".jsonl", { maxBytes: Math.min(budget, 8 * 1024 * 1024) })
          .catch(() => undefined));
      if (!file) {
        incomplete = true;
        continue;
      }
      budget -= file.buffer.length;
      // Validate the native file envelope before following links or interpreting usage.
      const row = z.object({
        sessionId: z.literal(sessionId),
        agentId: z.literal(agent),
        isSidechain: z.literal(true),
        uuid: z.string(),
        type: z.string(),
        parentUuid: z.string().nullish(),
        promptId: z.string().optional(),
        requestId: z.unknown().optional(),
        message: z.unknown().optional(),
      });
      const ancestry = new Map<string, string>();
      for (let start = 0, lines = 0; start < file.buffer.length; lines++) {
        if (lines >= 50000) {
          incomplete = true;
          break;
        }
        const end = file.buffer.indexOf(10, start);
        const line = file.buffer.toString("utf8", start, end < 0 ? file.buffer.length : end);
        start = end < 0 ? file.buffer.length : end + 1;
        if (!line) {
          continue;
        }
        const raw = safeParseJsonRecord(line);
        if (!raw) {
          incomplete = true;
          continue;
        }
        const decoded = row.safeParse(raw);
        if (!decoded.success) {
          continue;
        }
        const r = decoded.data;
        // A resumed file contains older invocations. Follow only descendants of this turn's prompt.
        const prompt =
          r.type === "user" && typeof r.promptId === "string"
            ? r.promptId
            : typeof r.parentUuid === "string"
              ? ancestry.get(r.parentUuid)
              : undefined;
        if (
          !prompt ||
          !prompts.has(prompt) ||
          (r.promptId !== undefined && r.promptId !== prompt)
        ) {
          continue;
        }
        ancestry.set(r.uuid, prompt);
        if (r.type !== "assistant" || !isRecord(r.message) || r.message.model === "<synthetic>") {
          continue;
        }
        const m = r.message;
        if (
          typeof r.requestId !== "string" ||
          !r.requestId ||
          typeof m.model !== "string" ||
          !m.model ||
          !m.stop_reason ||
          !isRecord(m.usage) ||
          ![
            m.usage.input_tokens,
            m.usage.output_tokens,
            m.usage.cache_read_input_tokens ?? 0,
            m.usage.cache_creation_input_tokens ?? 0,
          ].every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
        ) {
          incomplete = true;
          continue;
        }
        if (seen.has(r.requestId)) {
          continue;
        }
        seen.add(r.requestId);
        const usage = normalizeUsage(m.usage);
        if (!usage) {
          incomplete = true;
          continue;
        }
        calls.push({ model: m.model, usage });
        if (m.stop_reason === "end_turn" || m.stop_reason === "stop_sequence") {
          prompts.set(prompt, prompts.get(prompt)! - 1);
        }
      }
      // A result does not promise a disk flush. A missing final request leaves a lower bound.
      incomplete ||= [...prompts.values()].some((n) => n !== 0);
    }
  } catch {
    incomplete = true;
  }
  return { calls, incomplete };
}
