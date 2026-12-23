import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { memoryImportSourceForPath } from "../plugin-sdk/memory-host-markdown.js";
import { AsyncContext } from "../shared/async-context.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import type { JsonSchemaObject } from "../shared/json-schema.types.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { buildCliTranscriptCounters } from "./cli-transcript-usage.js";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "./embedded-agent-runner/usage-accumulator.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import type { RunIsolatedCompletionParams } from "./isolated-completion-types.js";
import {
  isMemoryScribeSelection,
  memoryImportResult,
  type MemoryScribeSource,
} from "./knowledge-scribe-scope.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";
import type { SandboxContext } from "./sandbox/types.js";
import type { ReadToolDetails } from "./sessions/tools/tool-contracts.js";
import { readToolOutputSchema } from "./sessions/tools/tool-schemas.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { isToolResultError } from "./tool-result-error.js";
import { normalizeUsage } from "./usage.js";

type NoteExtraction = {
  systemPrompt: string;
  outputSchema: JsonSchemaObject;
  readResult: (
    value: unknown,
    source: string,
    path: string,
  ) =>
    | { noDurableFacts: string }
    | { batches: { excerpt: string; items: unknown[] }[]; incomplete: boolean };
  maxBytes: number;
  defaultPrompt: string;
};

type MemoryImportRun = Omit<RunIsolatedCompletionParams, "systemPrompt" | "prompt"> & {
  tools: readonly AnyAgentTool[];
  instructions?: unknown;
};

const MEMORY_READ_RECEIPT_BYTES = 12;
const EMPTY_FILE_SHA256 = sha256Hex("");

type SourceReadPage = {
  path: string;
  version: string;
  sha256?: string;
  offset: number;
  cursor: number;
  next?: { offset: number; cursor?: number };
};

type ImportFile = { path: string; sha256?: string; savedMemory?: true };
type Completion = { readReceipt?: string };
type ReadPosition = NonNullable<SourceReadPage["next"]>;
const savedMemoryRecovery = {
  unavailable: "To copy saved memories, use the owner’s private chat outside the sandbox.",
  "migration-required":
    "These saved memories aren’t assigned to an agent. Run openclaw doctor --fix and restart OpenClaw.",
  "plugin-required": "Install or update the Memory LanceDB plugin and allow it to run.",
  incomplete:
    "A saved memory was only partly copied. Restore the exact version you started copying.",
  "source-changed": "Saved memories changed during the copy.",
  failed: "Couldn’t read the saved memories. Check that the originals are still available.",
};
type ImportProgress = {
  historyComplete?: boolean;
  extraction?: NoteExtraction;
  nextCursor?: string;
  expectsLanceDb?: boolean;
  lanceDbStatus?: keyof typeof savedMemoryRecovery;
  sourceRoot?: string;
  files?: readonly ImportFile[];
  completed: readonly string[];
  noDurableFacts?: string;
  unchanged?: true;
  unresolvedDate?: true;
  readPage?: SourceReadPage;
  requireSource?: ImportFile;
  requireRead?: ImportFile;
  completion?: Completion;
};

function compareReadPositions(left: ReadPosition, right: ReadPosition): number {
  return left.offset - right.offset || (left.cursor ?? 0) - (right.cursor ?? 0);
}

export function bindMemoryImportWorkspace(
  bindings: Readonly<Record<string, unknown>> | undefined,
  sandbox?: SandboxContext | null,
) {
  const observe = bindings?.knowledge_memory_import_progress;
  const bridge = sandbox?.fsBridge;
  if (!sandbox || !bridge || typeof observe !== "function") {
    return bindings;
  }
  const sourceWorkspace = isMemoryScribeSelection(bindings?.knowledge_scribe)
    ? sandbox.agentWorkspaceDir
    : (sandbox.workspaceCwd ?? sandbox.workspaceDir);
  const workspace = bridge.resolvePath({
    filePath: sourceWorkspace,
    cwd: sandbox.workspaceDir,
  });
  const workspaceDir = workspace.hostPath ?? sourceWorkspace;
  return {
    ...bindings,
    knowledge_memory_import_workspace: {
      workspaceDir,
      resolvePath: (filePath: string) =>
        bridge.resolvePath({ filePath, cwd: workspaceDir }).containerPath,
    },
    knowledge_memory_import_progress: (progress: ImportProgress, ...args: unknown[]): unknown =>
      observe({ ...progress, sourceRoot: workspace.containerPath }, ...args),
  };
}

export function hasLanceDbImportSource(
  config: OpenClawConfig,
  stateDir = resolveStateDir(),
): boolean {
  return (
    Boolean(config.plugins?.entries?.["memory-lancedb"]?.config?.dbPath) ||
    existsSync(join(stateDir, "memory", "lancedb", "memories.lance"))
  );
}

export function createMemoryScribeWork(scribe: unknown): MemoryScribeWork | undefined {
  if (isMemoryScribeSelection(scribe)) {
    return new MemoryScribeWork(scribe.sources);
  }
  return scribe === "memory" ? new MemoryScribeWork() : undefined;
}

export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    {
      sha256?: string;
      state: "unverified" | "skipped" | "processed" | "reviewed";
      savedMemory?: true;
    }
  >();
  private readonly reads = new Map<string, SourceReadPage & Completion>();
  private sourceRoot?: string;
  private workspaceChecked = false;
  private historyPending: boolean;
  private savedMemories?: "pending" | "complete" | keyof typeof savedMemoryRecovery;
  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;
  private extraction?: NoteExtraction;
  private nextCursor?: string;

  constructor(readonly sources?: readonly MemoryScribeSource[]) {
    this.historyPending = sources?.includes("sessions") === true;
    if (sources?.includes("memory-md")) {
      this.missingWorkspace.add("MEMORY.md");
    }
    if (sources?.includes("daily-notes")) {
      this.missingWorkspace.add("memory/");
    }
  }

  async runSelected(input: MemoryImportRun) {
    const { tools, instructions, ...model } = input;
    const { abortSignal: signal, assertCurrent } = model;
    const progress = tools.find((tool) => tool.name === "knowledge_memory_import_progress");
    const read = tools.find((tool) => tool.name === "read");
    if (!progress || !read) {
      throw new Error("This agent needs permission to read and import memory notes.");
    }
    const current = () => {
      signal?.throwIfAborted();
      assertCurrent?.();
    };
    let blockedReason: string | undefined;
    const invoke = async (tool: AnyAgentTool, args: Record<string, unknown>) => {
      current();
      const reply = await tool.execute(randomUUID(), args, signal);
      current();
      const refusal = readToolExecutionRefusal(reply);
      if (refusal && (args.operation === "check" || args.operation === "import_lancedb")) {
        return { refusal };
      }
      if (refusal) {
        blockedReason ??= refusal.reason;
        throw new Error(refusal.reason);
      }
      if (isToolResultError(reply)) {
        throw new Error("The memory tool could not complete this operation.");
      }
      return { details: reply.details };
    };
    let cursor: string | undefined;
    do {
      const { refusal } = await invoke(progress, {
        operation: "check",
        ...(cursor ? { cursor } : {}),
      });
      if (refusal) {
        memoryImportResult.getStore()?.(false, refusal.reason);
        return {
          text: `Scribe status: failed — ${refusal.reason}`,
          usage: undefined,
          transcriptUsage: buildCliTranscriptCounters(undefined),
          modelIterations: 0,
        };
      }
      const next = this.nextCursor;
      if (next && cursor && next <= cursor) {
        throw new Error("Couldn’t finish listing the selected notes.");
      }
      cursor = next;
    } while (cursor);
    const { extraction } = this;
    if (!extraction) {
      throw new Error("Couldn’t check the selected memory files.");
    }
    const prompt = extractTextFromChatContent(instructions, {
      joinWith: "\n",
      normalizeText: (text) => text.trim(),
    });
    const guidance = prompt === extraction.defaultPrompt ? undefined : prompt;
    const { runIsolatedCompletion } = await import("./isolated-completion.js");
    const totals = createUsageAccumulator();
    let modelIterations = 0;
    let providerFailure: Error | undefined;
    for (const [path, note] of this.files) {
      if (note.state !== "unverified" || !note.sha256 || note.savedMemory) {
        continue;
      }
      const file = { path, sha256: note.sha256 };
      const readPath = this.sourcePath(path);
      try {
        let position: Record<string, unknown> = {};
        let pending: Record<string, unknown> | undefined;
        let incomplete = false;
        let review: Record<string, unknown> = { noDurableFacts: "Empty note." };
        for (;;) {
          const { details: page } = await invoke(read, { path: readPath, ...position });
          if (
            !isRecord(page) ||
            typeof page.content !== "string" ||
            (page.kind !== "text" && page.kind !== "truncated")
          ) {
            throw new Error("Couldn’t read the selected note.");
          }
          let remaining = file.sha256 === EMPTY_FILE_SHA256 ? "" : page.content;
          while (remaining) {
            const prefix = truncateUtf8Prefix(remaining, extraction.maxBytes);
            const boundary = prefix.length < remaining.length ? prefix.lastIndexOf("\n") : -1;
            const excerpt = boundary < 0 ? prefix : prefix.slice(0, boundary + 1);
            remaining = remaining.slice(excerpt.length);
            if (!excerpt.trim()) {
              continue;
            }
            current();
            const reply = await runIsolatedCompletion({
              ...model,
              systemPrompt: extraction.systemPrompt,
              outputSchema: extraction.outputSchema,
              outputTextPolicy: "strict-visible",
              prompt: JSON.stringify({
                guidance,
                referenceDate: file.path.match(/(?:^|\/)(\d{4}-\d\d-\d\d)/u)?.[1],
                note: excerpt,
              }),
            }).catch((error: unknown) => {
              if (
                !(error instanceof IsolatedCompletionError) ||
                error.code === "runtime-unavailable" ||
                error.cause
              ) {
                providerFailure = toErrorObject(error, "The model couldn’t read the notes.");
              }
              throw error;
            });
            modelIterations++;
            mergeUsageIntoAccumulator(
              totals,
              normalizeUsage(reply.diagnosticUsage ?? reply.usage) ?? {
                usageReport: { state: "unavailable" },
              },
            );
            if (reply.truncated) {
              throw new Error("The model stopped before it finished reading the passage.");
            }
            const json = extractBalancedJsonPrefix(reply.text)?.json;
            if (!json) {
              throw new Error("Couldn’t extract facts from this note.");
            }
            const result = extraction.readResult(JSON.parse(json), excerpt, path);
            if ("noDurableFacts" in result) {
              review = result;
              continue;
            }
            incomplete ||= result.incomplete;
            const batches = pending ? [pending, ...result.batches] : result.batches;
            pending = incomplete ? undefined : batches.pop();
            for (const batch of batches) {
              await invoke(progress, { operation: "save", file, result: batch });
            }
          }
          if (page.kind === "text") {
            break;
          }
          if (!isRecord(page.continuation)) {
            throw new Error("Couldn’t continue reading the selected note.");
          }
          const { offset, cursor: next } = page.continuation;
          position = { offset, ...(next !== undefined ? { cursor: next } : {}) };
        }
        const readReceipt = this.reads.get(readPath)?.readReceipt;
        if (readReceipt && !incomplete) {
          await invoke(progress, {
            operation: "complete",
            file,
            readReceipt,
            result: pending ?? review,
          });
        }
      } catch (error) {
        current();
        if (error instanceof IsolatedCompletionError && error.code === "unsupported") {
          throw error;
        }
      }
    }
    const saved =
      this.savedMemories === "pending"
        ? await invoke(progress, { operation: "import_lancedb" })
        : undefined;
    if (!saved?.refusal && !modelIterations && providerFailure) {
      throw providerFailure;
    }
    current();
    const usage = toNormalizedUsage(totals);
    const transcriptUsage = buildCliTranscriptCounters(usage);
    transcriptUsage.contextUsage = { state: "unavailable" };
    transcriptUsage.usageReport = usage?.usageReport;
    transcriptUsage.cost = {
      ...transcriptUsage.cost,
      ...usage?.cost,
      status: usage?.cost ? "complete" : "unavailable",
    };
    const outcome = saved?.refusal
      ? { complete: false, text: `Scribe status: failed — ${saved.refusal.reason}` }
      : this.outcome(blockedReason);
    memoryImportResult.getStore()?.(outcome.complete, saved?.refusal?.reason ?? blockedReason);
    return { text: outcome.text, usage, transcriptUsage, modelIterations };
  }

  observe = async (
    progress: ImportProgress,
    completedFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
  ): Promise<string | true | undefined> => {
    if (progress.requireSource) {
      return this.uncheckedSource(progress.requireSource) ?? true;
    }
    if ("sourceRoot" in progress) {
      this.sourceRoot = progress.sourceRoot;
    }
    if (progress.readPage) {
      const page = progress.readPage;
      let previous = this.reads.get(page.path);
      if (previous && previous.version !== page.version) {
        this.reads.delete(page.path);
        previous = undefined;
      }
      const next = previous?.next;
      const expected = next ?? (previous?.sha256 === page.sha256 ? previous : undefined);
      const contiguous =
        (page.offset === 1 && page.cursor === 0) ||
        (expected !== undefined && compareReadPositions(page, expected) === 0);
      const advances = page.next
        ? !previous || (next !== undefined && compareReadPositions(page.next, next) > 0)
        : page.sha256 !== undefined;
      if (contiguous && advances) {
        const readReceipt = page.next
          ? undefined
          : (previous?.readReceipt ?? randomBytes(MEMORY_READ_RECEIPT_BYTES).toString("base64url"));
        this.reads.set(page.path, { ...page, readReceipt });
        return readReceipt;
      }
      return undefined;
    }
    if (progress.requireRead) {
      return (
        this.uncheckedSource(progress.requireRead) ??
        this.recheckChangedSource(progress.requireRead) ??
        this.remainingRead(progress.requireRead, progress.completion) ??
        true
      );
    }
    if (progress.historyComplete !== undefined) {
      this.historyPending = !progress.historyComplete;
    }
    if (progress.lanceDbStatus) {
      this.savedMemories = progress.lanceDbStatus;
    } else if (progress.completed.includes("lancedb")) {
      this.savedMemories = "complete";
    } else if (progress.files && progress.expectsLanceDb && this.sources?.includes("lancedb")) {
      this.savedMemories ??= "pending";
    }
    if (completedFile) {
      if (completedFile.savedMemory) {
        const version = `${completedFile.path}:${completedFile.sha256}`;
        if (this.files.get(version)?.state !== "processed") {
          this.files.set(version, {
            sha256: completedFile.sha256,
            state: progress.unchanged ? "skipped" : "processed",
            savedMemory: true,
          });
        }
        return undefined;
      }
      if (progress.unresolvedDate) {
        this.reads.delete(this.sourcePath(completedFile.path));
      }
      const checked = this.files.get(completedFile.path);
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        checked.sha256 === completedFile.sha256 &&
        progress.completed.includes(completedFile.path)
      ) {
        checked.state = progress.unchanged
          ? "skipped"
          : progress.noDurableFacts
            ? "reviewed"
            : "processed";
      }
    } else if (progress.files) {
      this.extraction = progress.extraction;
      this.nextCursor = progress.nextCursor;
      const found = new Set(progress.files.map((file) => file.path));
      if (this.missingWorkspace.has("memory/") && listDaily) {
        this.dailyInventory ??= listDaily()
          .then((names) => {
            if (names !== undefined) {
              this.missingWorkspace.delete("memory/");
              for (const name of names) {
                this.missingWorkspace.add(name);
              }
            }
          })
          .catch((error: unknown) => {
            this.dailyInventory = undefined;
            throw error;
          });
        await this.dailyInventory;
      }
      this.workspaceChecked = true;
      for (const path of requestedPaths ?? found) {
        if (found.has(path)) {
          this.missingWorkspace.delete(path);
        } else {
          this.reads.delete(this.sourcePath(path));
          if (this.files.has(path)) {
            this.files.set(path, { state: "unverified" });
          } else if (path === "MEMORY.md") {
            this.missingWorkspace.delete(path);
          }
        }
      }
      const completed = new Set(progress.completed);
      for (const { path, sha256 } of progress.files) {
        const previous = this.files.get(path);
        const key = this.sourcePath(path);
        const read = this.reads.get(key);
        if (
          read &&
          (sha256 && read.sha256 ? read.sha256 !== sha256 : previous && previous.sha256 !== sha256)
        ) {
          this.reads.delete(key);
        }
        if (
          (previous?.state === "processed" || previous?.state === "reviewed") &&
          previous.sha256 === sha256
        ) {
          continue;
        }
        this.files.set(path, {
          sha256,
          state: sha256 && completed.has(path) ? "skipped" : "unverified",
        });
      }
    }
    const next = this.nextAction();
    if (!next && (progress.lanceDbStatus || progress.completed.includes("lancedb"))) {
      return `End the run with this final reply. ${this.report()}`;
    }
    return next;
  };

  private sourcePath(path: string): string {
    if (!this.sourceRoot) {
      return path;
    }
    return this.sourceRoot.startsWith("/")
      ? posix.resolve(this.sourceRoot, path)
      : resolve(this.sourceRoot, path);
  }

  private uncheckedSource(file: ImportFile): string | undefined {
    const checked = this.files.get(file.path);
    if (
      checked &&
      !checked.savedMemory &&
      (file.sha256 === undefined || checked.sha256 === file.sha256)
    ) {
      return undefined;
    }
    const check = { operation: "check", files: [{ path: file.path }] };
    return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
  }

  private recheckChangedSource(file: ImportFile): string | undefined {
    const hash = this.reads.get(this.sourcePath(file.path))?.sha256;
    if (hash && file.sha256 && hash !== file.sha256) {
      const check = { operation: "check", files: [{ path: file.path }] };
      return `${file.path} changed. Call knowledge_memory_import_progress with ${JSON.stringify(check)} and use the returned file.`;
    }
    return undefined;
  }

  private remainingRead(file: ImportFile, completion?: Completion): string | undefined {
    const path = this.sourcePath(file.path);
    const page = this.reads.get(path);
    if (page?.readReceipt && page.sha256 === file.sha256 && file.sha256) {
      if (completion && completion.readReceipt !== page.readReceipt) {
        const lastPage = {
          path,
          offset: page.offset,
          ...(page.cursor ? { cursor: page.cursor } : {}),
        };
        return `Include the readReceipt from the final page in the complete call. To see it again, call read with ${JSON.stringify(lastPage)}.`;
      }
      return undefined;
    }
    const next = page?.next;
    return `Read ${file.path} through the end before completing it. Call OpenClaw’s read tool with ${JSON.stringify({ path, ...(next ? { offset: next.offset, cursor: next.cursor } : {}) })}.`;
  }

  private nextAction(): string | undefined {
    if (!this.sources) {
      return undefined;
    }
    for (const [path, file] of this.files) {
      if (file.state !== "unverified") {
        continue;
      }
      if (!file.sha256) {
        return `Check ${JSON.stringify(path)} with its SHA-256 from the authorized workspace. If the hash is unavailable, save its facts without a checkpoint and report that the file could not be confirmed.`;
      }
      const recheck = this.recheckChangedSource({ path, sha256: file.sha256 });
      if (recheck) {
        return recheck;
      }
      const read =
        this.remainingRead({ path, sha256: file.sha256 }) ??
        "Finish this source with its supported facts.";
      const fileArg = JSON.stringify({ path, sha256: file.sha256 });
      return `${read} After the final read, call knowledge_memory_import_progress with {"operation":"complete","file":${fileArg},"readReceipt":"<from the final page>","result":{"excerpt":"<exact passage>","items":[{"kind":"fact","text":"<fact from that passage>"}]}}. Replace the example with this source’s evidence and items, including facts already known. Only if it contains no durable facts, give result.noDurableFacts explaining why.`;
    }
    if (this.historyPending) {
      return 'Call knowledge_memory_import_progress with {"operation":"check"} to finish importing past conversations.';
    }
    const missing = this.missingWorkspace.values().next().value;
    if (!this.workspaceChecked || (missing === "memory/" && !this.dailyInventory)) {
      return 'Call knowledge_memory_import_progress with {"operation":"check"} to check the workspace sources selected in the import dialog.';
    }
    if (missing && missing !== "memory/") {
      const check = { operation: "check", files: [{ path: missing }] };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
    }
    if (this.savedMemories === "pending") {
      return 'Call knowledge_memory_import_progress with {"operation":"import_lancedb"} to copy this agent’s saved memories.';
    }
    return undefined;
  }

  formatReport = (text: string): string | undefined => {
    const status = text
      .split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i)
      .map((line) =>
        line
          .replace(/[*\x60>]/g, "")
          .trim()
          .replace(/^_+|_+$/g, ""),
      )
      .findLast((line) =>
        /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line),
      );
    if (this.historyPending || (this.savedMemories && this.savedMemories !== "complete")) {
      const report = this.report();
      const failure = /^Scribe status\s*:\s*(?:failed|needs[ -]attention)\s*[—–:-]?\s*(.+)$/i.exec(
        status ?? "",
      );
      if (failure && !report.includes(failure[1]!)) {
        return `${status} ${report.replace(/^Scribe status: needs attention — /, "")}`;
      }
      return report;
    }
    return /^Scribe status\s*:\s*done\b/i.test(status ?? "") ? this.report() : undefined;
  };

  report(): string {
    return this.outcome().text;
  }

  private outcome(blockedReason?: string) {
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const reviewed = states.filter(({ state }) => state === "reviewed").length;
    const unverified = states.length - processed - skipped - reviewed;
    const memories = states.filter((file) => file.savedMemory);
    const copied = memories.filter((file) => file.state === "processed").length;
    const known = memories.length - copied;
    const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
    const saved = (count: number) => `${count} saved memor${count === 1 ? "y" : "ies"}`;
    const already = [known ? saved(known) : "", skipped > known ? files(skipped - known) : ""]
      .filter(Boolean)
      .join(" and ");
    const savedIssue =
      this.savedMemories === "pending"
        ? "Couldn’t finish copying this agent’s saved memories."
        : this.savedMemories && this.savedMemories !== "complete"
          ? savedMemoryRecovery[this.savedMemories]
          : undefined;
    const missing = [
      this.missingWorkspace.has("MEMORY.md") ? "MEMORY.md" : undefined,
      [...this.missingWorkspace].some((path) => path !== "MEMORY.md") ? "memory notes" : undefined,
    ].filter(Boolean);
    const workspaceIssue = !this.workspaceChecked
      ? "Couldn’t check the selected files."
      : missing.length
        ? `Couldn’t finish checking ${missing.join(", ")}.`
        : "";
    const historyIssue = this.historyPending
      ? "Couldn’t finish importing past conversations."
      : undefined;
    const issues = [workspaceIssue, savedIssue, historyIssue].filter(Boolean).join(" ");
    let counts: string;
    if (!states.length) {
      counts = issues
        ? ""
        : this.savedMemories
          ? "No saved memories or files to copy."
          : "No files to copy.";
    } else if (skipped === states.length) {
      counts = `${issues ? "" : "Nothing new to copy. "}Already imported: ${already}.`;
    } else {
      counts = [
        copied ? `Copied ${saved(copied)}.` : undefined,
        processed > copied ? `Processed ${files(processed - copied)}.` : undefined,
        reviewed ? `Checked ${files(reviewed)} and found nothing to save.` : undefined,
        skipped ? `Already imported: ${already}.` : undefined,
        unverified ? `Couldn’t confirm whether ${files(unverified)} finished copying.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    }
    const summary = [counts, issues].filter(Boolean).join(" ");
    const complete = !issues && !unverified;
    const text = complete
      ? `Scribe status: done — ${summary}`
      : issues && this.extraction
        ? `Scribe status: failed — ${summary}`
        : `Scribe status: needs attention — ${summary} ${blockedReason || "Try again."}`;
    return { complete, text };
  }
}

type Source = Pick<SourceReadPage, "path" | "version" | "sha256">;

type CaptureSourceVersion = (version: string, sha256?: string) => void;

export const memoryReadSourceCapture = new AsyncContext<{
  forPath: (readPath: string) => CaptureSourceVersion | undefined;
  readonly footer: string;
}>(Symbol.for("openclaw.readSourceCapture"));

function formatMemoryReadReceipt(receipt: string): string {
  return `\n\n[Copy "readReceipt":"${receipt}" into the Memory import complete call.]`;
}

const receiptFooterForBudget = formatMemoryReadReceipt(
  Buffer.alloc(MEMORY_READ_RECEIPT_BYTES).toString("base64url"),
);

export function getMemoryReadFooterForBudget(): string {
  return memoryReadSourceCapture.getStore()?.footer ?? "";
}

export function isWorkspaceReadTool(tool: AnyAgentTool): tool is AnyAgentTool<ReadToolDetails> {
  return tool.name === "read" && tool.outputSchema === readToolOutputSchema;
}

export function wrapReadSourceCapture(
  tool: AnyAgentTool<ReadToolDetails>,
  cwd: string,
  observe: (page: SourceReadPage) => Promise<unknown>,
  options: {
    bridge?: Pick<SandboxFsBridge, "resolvePath">;
    workspaceDir?: string;
    sources?: readonly MemoryScribeSource[];
  } = {},
): AnyAgentTool<ReadToolDetails> {
  const { bridge, sources } = options;
  const sourcePath = (path: string) =>
    bridge ? bridge.resolvePath({ filePath: path, cwd }).containerPath : resolve(cwd, path);
  const root = sourcePath(options.workspaceDir ?? ".");
  return {
    ...tool,
    catalogMode: "direct-only",
    async execute(...args) {
      let source: Source | undefined;
      let changed = false;
      const result = await memoryReadSourceCapture.run(
        {
          forPath(readPath) {
            const file = sourcePath(readPath);
            const name = bridge
              ? posix.relative(root, file)
              : relative(root, file).split(sep).join("/");
            const selected =
              memoryImportSourceForPath(name) ??
              (sources?.includes("daily-notes") && name.toLowerCase().endsWith(".md")
                ? "daily-notes"
                : undefined);
            if (!selected || (sources && !sources.includes(selected))) {
              changed = true;
              return undefined;
            }
            return (version, sha256) => {
              changed ||=
                source !== undefined && (source.path !== file || source.version !== version);
              source = { path: file, version, sha256 };
            };
          },
          get footer() {
            return source && !changed ? receiptFooterForBudget : "";
          },
        },
        () => tool.execute(...args),
      );
      const details = result.details;
      if (changed || !source || (details.kind !== "text" && details.kind !== "truncated")) {
        return result;
      }
      const params = asOptionalObjectRecord(args[1]);
      const receipt = await observe({
        ...source,
        offset: typeof params?.offset === "number" ? params.offset : 1,
        cursor: typeof params?.cursor === "number" ? params.cursor : 0,
        next: details.kind === "truncated" ? details.continuation : undefined,
      });
      const lastIndex = result.content.length - 1;
      const last = result.content[lastIndex];
      if (typeof receipt !== "string" || last?.type !== "text") {
        return result;
      }
      const footer = formatMemoryReadReceipt(receipt);
      return {
        ...result,
        content: result.content.with(lastIndex, { ...last, text: last.text + footer }),
      };
    },
  };
}
