import path from "node:path";
import type { CliBackendExecuteContext } from "openclaw/plugin-sdk/cli-backend";
import { assertNoSymlinkParents, root } from "openclaw/plugin-sdk/file-access-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const MAX_TASKS = 128;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TURN_BYTES = 32 * 1024 * 1024;

type Report = NonNullable<CliBackendExecuteContext["reportAdditionalModelUsage"]>;
type Call = Parameters<Report>[0][number];

function nativeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function projectKey(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length <= 200) {
    return key;
  }
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) {
    hash = (hash * 31 + cwd.charCodeAt(i)) >>> 0;
  }
  return `${key.slice(0, 200)}-${hash.toString(36)}`;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function reportTranscript(
  data: Buffer,
  sessionId: string,
  agentId: string,
  promptId: string,
  seen: Set<string>,
  calls: Call[],
  runs: number,
) {
  const owned = new Set<string>();
  let complete = true;
  let finished = false;
  let completedRuns = 0;
  // Rows are appended in parent order. A reused agent file can contain interleaved branches.
  for (let start = 0, lines = 0; start < data.length; lines++) {
    if (lines === 50_000) {
      return false;
    }
    const end = data.indexOf(0x0a, start);
    const line = data.toString("utf8", start, end < 0 ? data.length : end);
    start = end < 0 ? data.length : end + 1;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      complete = false;
      continue;
    }
    if (
      !isRecord(row) ||
      row.agentId !== agentId ||
      row.sessionId !== sessionId ||
      row.isSidechain !== true ||
      !nativeId(row.uuid)
    ) {
      continue;
    }
    if (row.promptId !== undefined && row.promptId !== promptId) {
      continue;
    }
    if (
      !(row.type === "user" && row.promptId === promptId) &&
      !(typeof row.parentUuid === "string" && owned.has(row.parentUuid))
    ) {
      continue;
    }
    owned.add(row.uuid);
    if (row.type !== "assistant") {
      continue;
    }
    const message = row.message;
    if (isRecord(message) && message.model === "<synthetic>") {
      continue;
    }
    if (
      !nativeId(row.requestId) ||
      !isRecord(message) ||
      !nativeId(message.id) ||
      typeof message.stop_reason !== "string" ||
      !message.stop_reason ||
      typeof message.model !== "string" ||
      !/^[a-zA-Z0-9_.:-]{1,200}$/.test(message.model) ||
      !isRecord(message.usage)
    ) {
      complete = false;
      continue;
    }
    // A file ending at a tool request does not yet contain the child's final request.
    finished = message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence";
    if (seen.has(row.requestId)) {
      continue;
    }
    const usage = message.usage;
    const input = usage.input_tokens;
    const output = usage.output_tokens;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const cacheWrite1h = isRecord(usage.cache_creation)
      ? (usage.cache_creation.ephemeral_1h_input_tokens ?? 0)
      : 0;
    if (
      tokenCount(input) &&
      tokenCount(output) &&
      tokenCount(cacheRead) &&
      tokenCount(cacheWrite) &&
      tokenCount(cacheWrite1h) &&
      cacheWrite1h <= cacheWrite
    ) {
      seen.add(row.requestId);
      if (finished) {
        completedRuns++;
      }
      calls.push({
        model: message.model,
        usage: { input, output, cacheRead, cacheWrite, cacheWrite1h },
      });
    } else {
      complete = false;
    }
  }
  return complete && finished && completedRuns === runs;
}

/** Native task notification ownership is separate from the cost of a particular invocation. */
export class ClaudeChildUsage {
  private sessionId?: string;
  private readonly prompts = new Set<string>();
  private readonly launches = new Map<string, { prompt: string; parent?: string }>();
  private readonly tasks = new Map<
    string,
    { id: string; prompt: string; parent?: string; toolIds: string[]; stops: number; file?: string }
  >();
  private incomplete = false;

  prompt(input: Record<string, unknown>) {
    if (!nativeId(input.session_id) || !nativeId(input.prompt_id)) {
      return;
    }
    this.sessionId ??= input.session_id;
    if (input.session_id === this.sessionId && this.prompts.size < MAX_TASKS) {
      this.prompts.add(input.prompt_id);
    }
  }

  launch(input: Record<string, unknown>, toolId: unknown) {
    if (
      (input.tool_name !== "Agent" && input.tool_name !== "SendMessage") ||
      !nativeId(toolId) ||
      !this.sessionId ||
      input.session_id !== this.sessionId ||
      !nativeId(input.prompt_id) ||
      !this.prompts.has(input.prompt_id) ||
      (input.agent_id != null && !nativeId(input.agent_id))
    ) {
      return;
    }
    if (this.launches.size >= MAX_TASKS) {
      this.incomplete = true;
      return;
    }
    this.launches.set(toolId, { prompt: input.prompt_id, parent: input.agent_id ?? undefined });
  }

  taskStarted(task: Record<string, unknown>) {
    if (
      task.task_type !== "local_agent" ||
      !nativeId(task.tool_use_id) ||
      !nativeId(task.task_id) ||
      task.session_id !== this.sessionId
    ) {
      return;
    }
    const launch = this.launches.get(task.tool_use_id);
    if (!launch) {
      return;
    }
    this.launches.delete(task.tool_use_id);
    const parent = task.parent_task_id ?? launch.parent;
    if (parent != null && (!nativeId(parent) || (launch.parent && launch.parent !== parent))) {
      return;
    }
    if (task.owned_by_subagent === true && !parent) {
      return;
    }
    const key = task.task_id + ":" + launch.prompt;
    const existing = this.tasks.get(key);
    if (existing) {
      existing.toolIds.push(task.tool_use_id);
      return;
    }
    if (this.tasks.size >= MAX_TASKS) {
      this.incomplete = true;
      return;
    }
    this.tasks.set(key, {
      id: task.task_id,
      prompt: launch.prompt,
      parent,
      toolIds: [task.tool_use_id],
      stops: 0,
    });
  }

  stop(input: Record<string, unknown>) {
    if (
      input.session_id !== this.sessionId ||
      !nativeId(input.agent_id) ||
      !nativeId(input.prompt_id)
    ) {
      return;
    }
    const task = this.tasks.get(input.agent_id + ":" + input.prompt_id);
    if (!task) {
      return;
    }
    task.stops++;
    task.file =
      typeof input.agent_transcript_path === "string" ? input.agent_transcript_path : undefined;
  }

  async report(context: CliBackendExecuteContext, sessionId: string | undefined) {
    const report = context.reportAdditionalModelUsage;
    if (!report || (!this.tasks.size && !this.incomplete)) {
      return;
    }
    const config =
      context.env.CLAUDE_CONFIG_DIR || (context.env.HOME && path.join(context.env.HOME, ".claude"));
    if (
      !sessionId ||
      sessionId !== this.sessionId ||
      !config ||
      !path.isAbsolute(config) ||
      !path.isAbsolute(context.cwd)
    ) {
      report([{ unavailable: true }], []);
      return;
    }
    const directory = path.join(
      "projects",
      projectKey(context.cwd.normalize("NFC")),
      sessionId,
      "subagents",
    );
    let budget = MAX_TURN_BYTES;
    const seen = new Set<string>();
    const calls: Call[] = [];
    const accountedToolIds: string[] = [];
    try {
      await assertNoSymlinkParents({
        rootDir: path.parse(config).root,
        targetPath: path.join(config, directory),
        requireDirectories: true,
      });
      const safe = await root(config, { symlinks: "reject", hardlinks: "reject" });
      for (const task of this.tasks.values()) {
        if (context.abortSignal?.aborted) {
          return;
        }
        const chain = new Set([task.id]);
        let parent = task.parent;
        while (parent && !chain.has(parent)) {
          chain.add(parent);
          const ancestor = this.tasks.get(parent + ":" + task.prompt);
          if (!ancestor) {
            break;
          }
          parent = ancestor.parent;
        }
        // An unrelated nested/internal task must not authorize reading its file.
        if (parent) {
          continue;
        }
        accountedToolIds.push(...task.toolIds);
        const file = path.join(directory, "agent-" + task.id + ".jsonl");
        if (
          task.stops !== task.toolIds.length ||
          !budget ||
          task.file !== path.join(config, file)
        ) {
          this.incomplete = true;
          continue;
        }
        const data = await safe
          .read(file, { maxBytes: Math.min(MAX_FILE_BYTES, budget) })
          .catch(() => undefined);
        if (!data) {
          this.incomplete = true;
          continue;
        }
        budget -= data.buffer.length;
        if (context.abortSignal?.aborted) {
          return;
        }
        const complete = reportTranscript(
          data.buffer,
          sessionId,
          task.id,
          task.prompt,
          seen,
          calls,
          task.toolIds.length,
        );
        this.incomplete ||= !complete;
      }
    } catch {
      // Optional native persistence is not a condition for delivering the parent's answer.
      this.incomplete = true;
    }
    if (this.incomplete) {
      calls.push({ unavailable: true });
    }
    if (calls.length) {
      report(calls, accountedToolIds);
    }
  }
}
