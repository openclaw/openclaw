import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { memoryImportSourceForPath } from "../plugin-sdk/memory-host-markdown.js";
import { AsyncContext } from "../shared/async-context.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";
import type { SandboxContext } from "./sandbox/types.js";
import type { ReadToolDetails } from "./sessions/tools/tool-contracts.js";
import { readToolOutputSchema } from "./sessions/tools/tool-schemas.js";

const MEMORY_READ_RECEIPT_BYTES = 12;

type SourceReadPage = {
  path: string;
  version: string;
  sha256?: string;
  offset: number;
  cursor: number;
  next?: { offset: number; cursor?: number };
};

type ImportFile = { path: string; sha256?: string };
type ImportFailure = { inputRejected: true } | { checkFailed: string };
type Completion = { readReceipt?: string };
type ReadPosition = NonNullable<SourceReadPage["next"]>;
type ImportProgress = {
  sourceRoot?: string;
  files?: readonly ImportFile[];
  lanceDbPreview?: boolean;
  completed: readonly string[];
  saved?: number;
  unresolvedDate?: true;
  nextCursor?: string;
  expectsLanceDb?: boolean;
  lanceDbStatus?: "unavailable" | "failed" | "migration-required" | "plugin-required";
  noDurableFacts?: string;
  unchanged?: true;
  readPage?: SourceReadPage;
  requireRead?: ImportFile;
  completion?: Completion;
};

const unassignedLanceDb = "These LanceDB memories have no assigned agent.";
const lanceDbRecovery = {
  "migration-required": `${unassignedLanceDb} Run openclaw doctor --fix, then restart OpenClaw.`,
  "plugin-required":
    "To import saved memories, make sure the Memory (LanceDB) plugin is installed, up to date, and allowed.",
};

function reportedStatus(text: string) {
  const lines = text.split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i).map((line) =>
    line
      .replace(/[*\x60>]/g, "")
      .trim()
      .replace(/^_+|_+$/g, ""),
  );
  const index = lines.findLastIndex((line) =>
    /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line),
  );
  return index < 0 ? undefined : lines.slice(index).filter(Boolean).join(" ");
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

function compareReadPositions(left: ReadPosition, right: ReadPosition): number {
  return left.offset - right.offset || (left.cursor ?? 0) - (right.cursor ?? 0);
}

export function bindMemoryImportWorkspace(
  bindings: Readonly<Record<string, unknown>> | undefined,
  sandbox?: SandboxContext | null,
) {
  const observe = bindings?.knowledge_memory_import_progress;
  if (!sandbox?.fsBridge || typeof observe !== "function") {
    return bindings;
  }
  const sourceRoot = sandbox.fsBridge.resolvePath({
    filePath: sandbox.workspaceCwd ?? ".",
    cwd: sandbox.workspaceDir,
  }).containerPath;
  return {
    ...bindings,
    knowledge_memory_import_progress: (progress: ImportProgress, ...args: unknown[]): unknown =>
      observe({ ...progress, sourceRoot }, ...args),
  };
}

export function createMemoryScribeWork(scribe: unknown): MemoryScribeWork | undefined {
  if (isMemoryScribeSelection(scribe)) {
    return new MemoryScribeWork(scribe.sources);
  }
  return scribe === "memory" ? new MemoryScribeWork() : undefined;
}

/** Projects this run's checkpoint results, not the model's recollection of earlier runs. */
export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    {
      sha256?: string;
      state: "unverified" | "skipped" | "processed" | "reviewed";
      facts?: "saved" | "known";
    }
  >();
  private readonly reads = new Map<string, SourceReadPage & Completion>();
  private sourceRoot?: string;
  private workspaceChecked = false;
  private unresolvedDate = false;
  private savedMemoriesPending = false;
  private workspaceOnly = false;
  private lanceDbStatus?: ImportProgress["lanceDbStatus"];

  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;
  private lastContinuation?: string;
  private lastError?: ImportFailure;

  constructor(readonly sources?: readonly MemoryScribeSource[]) {
    if (sources?.includes("memory-md")) {
      this.savedMemoriesPending = true;
      this.missingWorkspace.add("MEMORY.md");
    }
    if (sources?.includes("dreams")) {
      this.missingWorkspace.add("DREAMS.md");
    }
    if (sources?.includes("daily-notes")) {
      this.missingWorkspace.add("memory/");
    }
  }

  observe = async (
    progress: ImportProgress | { listedSource: string } | ImportFailure,
    sourceFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
  ): Promise<string | true | { sha256: string } | undefined> => {
    if ("inputRejected" in progress || "checkFailed" in progress) {
      this.lastError = progress;
      return undefined;
    }
    if ("listedSource" in progress) {
      const file = this.files.get(progress.listedSource);
      if (!file?.sha256) {
        return undefined;
      }
      return { sha256: file.sha256 };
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
        this.recheckChangedSource(progress.requireRead) ??
        this.remainingRead(progress.requireRead, progress.completion) ??
        true
      );
    }
    this.lastError = undefined;
    this.unresolvedDate ||= progress.unresolvedDate === true;
    const imported = progress.completed.includes("lancedb");
    if (imported || progress.lanceDbStatus || progress.lanceDbPreview) {
      this.lanceDbStatus = progress.lanceDbStatus;
      if (imported) {
        this.savedMemoriesPending = false;
      }
    }
    if (sourceFile) {
      const checked = this.files.get(sourceFile.path);
      if (sourceFile.path.startsWith("lancedb:") && progress.completed.includes(sourceFile.path)) {
        if (checked?.state !== "processed") {
          this.files.set(sourceFile.path, {
            sha256: sourceFile.sha256,
            state: progress.unchanged ? "skipped" : "processed",
          });
        }
        return undefined;
      }
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        checked.sha256 === sourceFile.sha256
      ) {
        if (progress.saved !== undefined && checked.facts !== "saved") {
          checked.facts = progress.saved > 0 ? "saved" : "known";
        }
        if (progress.completed.includes(sourceFile.path)) {
          checked.state = progress.unchanged
            ? "skipped"
            : progress.noDurableFacts && !checked.facts
              ? "reviewed"
              : "processed";
        }
      }
    } else if (progress.files) {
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
      if (!this.workspaceChecked && progress.expectsLanceDb === false) {
        this.savedMemoriesPending = false;
        this.workspaceOnly = true;
      }
      this.workspaceChecked = true;
      for (const path of requestedPaths ?? found) {
        this.missingWorkspace.delete(path);
        if (!found.has(path)) {
          this.reads.delete(this.sourcePath(path));
          this.files.delete(path);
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
          previous &&
          previous.sha256 === sha256 &&
          (previous.state === "processed" ||
            previous.state === "reviewed" ||
            (previous.state === "unverified" && !completed.has(path)))
        ) {
          continue;
        }
        this.files.set(path, {
          sha256,
          state: completed.has(path) ? "skipped" : "unverified",
        });
      }
    }
    const next = this.nextAction();
    if (!next && (imported || this.lanceDbStatus)) {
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

  private recheckChangedSource(file: ImportFile): string | undefined {
    const hash = this.reads.get(this.sourcePath(file.path))?.sha256;
    if (hash && file.sha256 && hash !== file.sha256) {
      const check = this.workspaceOnly
        ? { operation: "check", files: [{ path: file.path }] }
        : { operation: "check", file: { path: file.path } };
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
      const fileArg = JSON.stringify(this.workspaceOnly ? { path, sha256: file.sha256 } : { path });
      if (path === "DREAMS.md") {
        return `${read} Save grounded inferences with knowledge_create_claim, then call knowledge_memory_import_progress with operation "complete", file ${fileArg}, and the readReceipt from the final page.`;
      }
      const review = this.workspaceOnly
        ? "Only if it contains no durable facts, give result.noDurableFacts explaining why."
        : 'Standing preferences and decisions are durable. When no durable fact is present, use a single "skip" item with the reason as its text.';
      return `${read} Use save for earlier batches and quotations. After the final read, call knowledge_memory_import_progress with {"operation":"complete","file":${fileArg},"readReceipt":"<from the final page>","result":{"excerpt":"<exact passage>","items":[{"kind":"fact","text":"<fact from that passage>"}]}}. Replace the example with this source’s evidence and items, including facts already known. ${review}`;
    }
    const missing = this.missingWorkspace.values().next().value;
    if (!this.workspaceChecked || (missing === "memory/" && !this.dailyInventory)) {
      return 'Call knowledge_memory_import_progress with {"operation":"check"} to check the workspace sources selected in the import dialog.';
    }
    if (missing && missing !== "memory/") {
      const check = this.workspaceOnly
        ? { operation: "check", files: [{ path: missing }] }
        : { operation: "check", file: { path: missing } };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
    }
    if (this.savedMemoriesPending && !this.lanceDbStatus) {
      return 'Call knowledge_memory_import_progress with {"operation":"import","file":{"path":"lancedb"}} to copy this agent’s saved memories.';
    }
    return undefined;
  }

  continueIncomplete(finalText: string): string | undefined {
    if (this.lastError && "checkFailed" in this.lastError) {
      return undefined;
    }
    const correction = this.lastError
      ? 'The previous call saved nothing. Call knowledge_memory_import_progress with {"operation":"check"} and follow its nextAction.'
      : undefined;
    const next = this.nextAction() ?? correction;
    if (
      !next ||
      next === this.lastContinuation ||
      (!correction &&
        !/^Scribe status\s*:\s*done\b/i.test(reportedStatus(finalText) ?? "") &&
        finalText.trim() !== this.report())
    ) {
      return undefined;
    }
    this.lastContinuation = next;
    this.lastError = undefined;
    return correction ?? next;
  }

  formatReport = (text: string): string | undefined => {
    if (this.lastError && "checkFailed" in this.lastError) {
      return this.report();
    }
    const status = reportedStatus(text) ?? "";
    if ((!status && this.sources) || /^Scribe status\s*:\s*done\b/i.test(status)) {
      return this.report();
    }
    const failure =
      /^(Scribe status\s*:\s*(?:failed|needs[ -]attention))\b\s*[—–:-]?\s*(.*)$/i.exec(status);
    if (failure) {
      const recovery = this.lanceDbStatus;
      if (recovery === "migration-required" || recovery === "plugin-required") {
        const normalize = (clause: string) =>
          clause
            .replace(/[.!?;]+$/, "")
            .trim()
            .toLowerCase();
        const known = new Set(
          [...lanceDbRecovery[recovery].split(/(?<=[.!?])\s+/), "Start the import again."].map(
            normalize,
          ),
        );
        const detail = failure[2]!
          .split(/(?<=[.!?;])\s+/)
          .filter((sentence) => {
            const clause = normalize(sentence);
            if (!clause || known.has(clause)) {
              return false;
            }
            if (recovery !== "migration-required") {
              return true;
            }
            const isProgress =
              /^(?:(?:\d+ )?(?:lancedb )?memor(?:y|ies) (?:were |was )?processed|processed \d+ (?:lancedb )?memor(?:y|ies))(?: but not assigned to an agent)?$/.test(
                clause,
              );
            return (
              !isProgress &&
              ![
                "lancedb migration required",
                "lancedb migration is required",
                "lancedb needs migration",
              ].includes(clause)
            );
          })
          .join(" ");
        return this.report(detail ? `${failure[1]} — ${detail}` : undefined);
      }
      if (
        recovery ||
        [...this.files.values()].some((file) => file.facts || file.state === "processed")
      ) {
        return this.report(status);
      }
    }
    return undefined;
  };

  report(reportedFailure?: string): string {
    const checkFailure =
      this.lastError && "checkFailed" in this.lastError ? this.lastError.checkFailed : undefined;
    const failure = checkFailure ? `Scribe status: failed — ${checkFailure}` : reportedFailure;
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const reviewed = states.filter(({ state }) => state === "reviewed").length;
    const partial = states.filter(
      (file) => file.state === "unverified" && file.facts === "saved",
    ).length;
    const unverified = states.length - processed - skipped - reviewed - partial;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const uncheckedLanceDb =
      this.workspaceChecked &&
      this.savedMemoriesPending &&
      (!this.lanceDbStatus || this.lanceDbStatus === "unavailable");
    const missing = [
      this.missingWorkspace.has("MEMORY.md") ? "MEMORY.md" : undefined,
      this.missingWorkspace.has("DREAMS.md") ? "DREAMS.md" : undefined,
      [...this.missingWorkspace].some((path) => path.startsWith("memory/"))
        ? "daily notes"
        : undefined,
    ].filter(Boolean);
    const lanceDbIssue = this.lanceDbStatus
      ? {
          ...lanceDbRecovery,
          "migration-required": /\bopenclaw doctor --fix\b/i.test(failure ?? "")
            ? [
                unassignedLanceDb,
                /\brestart OpenClaw\b/i.test(failure ?? "") ? undefined : "Restart OpenClaw.",
              ]
                .filter(Boolean)
                .join(" ")
            : lanceDbRecovery["migration-required"],
          failed:
            "Could not read LanceDB memories. Check the Memory (LanceDB) plugin and its database.",
          unavailable: this.savedMemoriesPending
            ? "LanceDB memories were skipped. Import them in the owner’s private chat outside the sandbox."
            : "LanceDB memories were skipped in this conversation.",
        }[this.lanceDbStatus]
      : undefined;
    const issues = [
      !this.workspaceChecked
        ? "This run did not check the selected Memory files."
        : missing.length
          ? `This run did not finish checking ${missing.join(", ")}.`
          : undefined,
      uncheckedLanceDb && !this.lanceDbStatus
        ? "This run did not check the selected LanceDB memories."
        : undefined,
      lanceDbIssue && !failure?.includes(lanceDbIssue) ? lanceDbIssue : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    let counts: string;
    if (!states.length) {
      counts = issues || failure ? "" : "No Memory files to import.";
    } else if (skipped === states.length) {
      counts = `${issues || failure ? "" : "Nothing new to import. "}Already imported: ${files(skipped)}.`;
    } else {
      counts = [
        processed ? `Processed ${files(processed)}.` : undefined,
        reviewed ? `Reviewed ${files(reviewed)} with no durable facts reported.` : undefined,
        skipped ? `Skipped ${files(skipped)} already imported.` : undefined,
        partial ? `Saved facts from ${files(partial)} without a completed checkpoint.` : undefined,
        unverified ? `Could not confirm the import for ${files(unverified)}.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    }
    const dateNote = this.unresolvedDate
      ? "A date was unresolved. The original quotation was kept."
      : undefined;
    const summary = [counts, dateNote, issues]
      .filter((part) => part && !failure?.includes(part))
      .join(" ");
    const needsRetry =
      !this.workspaceChecked ||
      missing.length > 0 ||
      uncheckedLanceDb ||
      (this.lanceDbStatus !== undefined && this.lanceDbStatus !== "unavailable") ||
      states.some(({ state, sha256 }) => state === "unverified" && (this.sources || sha256));
    if (!needsRetry && !failure) {
      return `Scribe status: done — ${summary}`;
    }
    return [
      failure ?? "Scribe status: needs attention —",
      summary,
      checkFailure ||
      this.lanceDbStatus === "unavailable" ||
      /\b(?:and retry|then retry|start the import again)\b/i.test(failure ?? "")
        ? undefined
        : "Start the import again.",
    ]
      .filter(Boolean)
      .join(" ");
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
            const selected = memoryImportSourceForPath(name);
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
